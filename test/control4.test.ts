/**
 * Tests for the Control4 protocol module (src/lib/control4.ts).
 *
 * Tests the pure logic layer (color math, protocol formatting, response
 * parsing, device detection) without any zigbee-herdsman dependencies.
 * Ported from the external converter's c4-protocol.test.mjs; the
 * buildRawFrame/buildSendOptions tests were retired with those functions
 * (replaced by the Endpoint.zclCommand I/O path, covered in device tests).
 */

import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {
    ACTION_VALUES,
    applyGamma,
    BUTTONS,
    buildLedColorState,
    C4_CLUSTER,
    C4_MIB_PROFILE,
    classifyDeviceType,
    DIM_TYPE_MAP,
    dimCodeType,
    formatGetCommand,
    formatSetCommand,
    GENBASIC_ATTRS,
    getButtonsForDeviceType,
    getSeqCounter,
    hsvToRgbHex,
    isValidColorHex,
    LED_IDS,
    LED_MODES,
    MODEL_DESCRIPTIONS,
    MODEL_NAMES,
    nextSeq,
    normalizeColorHex,
    parseButtonEvent,
    parseDimmingResponse,
    parseDimmingWriteParam,
    parseDimResponse,
    parseLedColorResponse,
    parseLoadStatus,
    parseLoadTelemetry,
    parseParamResponse,
    parseResponseSeq,
    resetC4ButtonLogState,
    resetSeqCounter,
    rgbHexToHs,
    xyToRgbHex,
} from "../src/lib/control4";
import {logger} from "../src/lib/logger";

describe("Control4 protocol", () => {
    describe("Constants", () => {
        it("C4_MIB_PROFILE is 0xC25C", () => {
            expect(C4_MIB_PROFILE).toBe(0xc25c);
            expect(C4_MIB_PROFILE).toBe(49756);
        });

        it("C4_CLUSTER is 1", () => {
            expect(C4_CLUSTER).toBe(1);
        });

        it("BUTTONS has 6 entries with 1-based indices", () => {
            expect(BUTTONS).toHaveLength(6);
            expect(BUTTONS[0]).toEqual({idx: 1, id: "00"});
            expect(BUTTONS[5]).toEqual({idx: 6, id: "05"});
        });

        it("LED_IDS maps 1-based names to C4 wire IDs", () => {
            expect(LED_IDS.top).toBe("01");
            expect(LED_IDS.bottom).toBe("04");
            expect(LED_IDS["1"]).toBe("00");
            expect(LED_IDS["6"]).toBe("05");
        });

        it("LED_MODES maps on/off to C4 mode codes", () => {
            expect(LED_MODES.on).toBe("03");
            expect(LED_MODES.off).toBe("04");
        });

        it("ACTION_VALUES has 64 entries (6 buttons + 2 paddles x 8 action types)", () => {
            expect(ACTION_VALUES).toHaveLength(64);
            expect(ACTION_VALUES).toContain("button_1_press");
            expect(ACTION_VALUES).toContain("button_6_click_4");
        });

        it("ACTION_VALUES contains every paddle variant (frozen contract)", () => {
            for (const paddle of ["paddle_up", "paddle_down"]) {
                expect(ACTION_VALUES).toContain(`${paddle}_press`);
                expect(ACTION_VALUES).toContain(`${paddle}_scene`);
                expect(ACTION_VALUES).toContain(`${paddle}_click_1`);
                expect(ACTION_VALUES).toContain(`${paddle}_click_2`);
                expect(ACTION_VALUES).toContain(`${paddle}_click_3`);
                expect(ACTION_VALUES).toContain(`${paddle}_click_4`);
                expect(ACTION_VALUES).toContain(`${paddle}_hold`);
                expect(ACTION_VALUES).toContain(`${paddle}_hold_release`);
            }
        });

        it("DIM_TYPE_MAP maps dim codes to device types", () => {
            expect(DIM_TYPE_MAP["01"]).toBe("dimmer");
            expect(DIM_TYPE_MAP["02"]).toBe("keypaddim");
        });

        it("MODEL_NAMES and MODEL_DESCRIPTIONS cover all device types", () => {
            for (const type of ["dimmer", "keypaddim", "keypad"]) {
                expect(MODEL_NAMES[type]).toBeDefined();
                expect(MODEL_DESCRIPTIONS[type]).toBeDefined();
            }
        });

        it("GENBASIC_ATTRS includes essential ZCL attributes", () => {
            expect(GENBASIC_ATTRS).toContain("manufacturerName");
            expect(GENBASIC_ATTRS).toContain("modelId");
            expect(GENBASIC_ATTRS).toContain("powerSource");
        });
    });

    describe("applyGamma", () => {
        it("maps 0 to 0", () => {
            expect(applyGamma(0)).toBe(0);
        });

        it("maps 1 to 255", () => {
            expect(applyGamma(1)).toBe(255);
        });

        it("maps 0.5 to ~64 with gamma=2.0 (0.5^2 x 255 = 63.75)", () => {
            expect(applyGamma(0.5)).toBe(64);
        });

        it("clamps negative values to 0", () => {
            expect(applyGamma(-0.5)).toBe(0);
        });

        it("clamps values > 1 to 255", () => {
            expect(applyGamma(1.5)).toBe(255);
        });

        it("compresses low values (gamma > 1 makes dark colors darker)", () => {
            // 0.1 -> 0.1^2 = 0.01 -> 0.01 x 255 = 2.55 -> 3
            expect(applyGamma(0.1)).toBe(3);
        });
    });

    describe("hsvToRgbHex", () => {
        it("converts pure red (0, 100, 1)", () => {
            expect(hsvToRgbHex(0, 100, 1)).toBe("ff0000");
        });

        it("converts pure green (120, 100, 1)", () => {
            expect(hsvToRgbHex(120, 100, 1)).toBe("00ff00");
        });

        it("converts pure blue (240, 100, 1)", () => {
            expect(hsvToRgbHex(240, 100, 1)).toBe("0000ff");
        });

        it("converts white (0, 0, 1)", () => {
            expect(hsvToRgbHex(0, 0, 1)).toBe("ffffff");
        });

        it("converts black (any hue, any sat, 0)", () => {
            expect(hsvToRgbHex(0, 100, 0)).toBe("000000");
            expect(hsvToRgbHex(180, 50, 0)).toBe("000000");
        });

        it("default v=1 when not specified", () => {
            expect(hsvToRgbHex(0, 100)).toBe("ff0000");
        });

        it("handles near-blue (241, 92): the gamma correction use case", () => {
            // Before gamma: would produce 1814ff (washed out).
            // After gamma (2.0): should produce 0000ff or very close.
            const result = hsvToRgbHex(241, 92, 1);
            const r = Number.parseInt(result.substring(0, 2), 16);
            const g = Number.parseInt(result.substring(2, 4), 16);
            const b = Number.parseInt(result.substring(4, 6), 16);
            expect(b).toBe(255);
            expect(r).toBeLessThan(5);
            expect(g).toBeLessThan(5);
        });

        it("handles yellow (60, 100, 1)", () => {
            expect(hsvToRgbHex(60, 100, 1)).toBe("ffff00");
        });

        it("handles cyan (180, 100, 1)", () => {
            expect(hsvToRgbHex(180, 100, 1)).toBe("00ffff");
        });

        it("handles magenta (300, 100, 1)", () => {
            expect(hsvToRgbHex(300, 100, 1)).toBe("ff00ff");
        });

        it("half brightness red (0, 100, 0.5)", () => {
            // v=0.5, so max channel = 0.5, with gamma: (0.5)^2 x 255 = 63.75 ~ 64
            expect(hsvToRgbHex(0, 100, 0.5)).toBe("400000");
        });
    });

    describe("xyToRgbHex", () => {
        it("returns 000000 when y=0 (singularity)", () => {
            expect(xyToRgbHex(0.3, 0)).toBe("000000");
        });

        it("converts D65 white point (0.3127, 0.3290) to near-white", () => {
            const result = xyToRgbHex(0.3127, 0.329);
            const r = Number.parseInt(result.substring(0, 2), 16);
            const g = Number.parseInt(result.substring(2, 4), 16);
            const b = Number.parseInt(result.substring(4, 6), 16);
            expect(r).toBeGreaterThan(200);
            expect(g).toBeGreaterThan(200);
            expect(b).toBeGreaterThan(200);
        });

        it("converts red-ish CIE coordinates", () => {
            const result = xyToRgbHex(0.6, 0.3);
            const r = Number.parseInt(result.substring(0, 2), 16);
            const g = Number.parseInt(result.substring(2, 4), 16);
            expect(r).toBeGreaterThan(g); // Red should dominate
        });
    });

    describe("rgbHexToHs", () => {
        it("converts pure red ff0000", () => {
            expect(rgbHexToHs("ff0000")).toEqual({hue: 0, saturation: 100});
        });

        it("converts pure green 00ff00", () => {
            expect(rgbHexToHs("00ff00")).toEqual({hue: 120, saturation: 100});
        });

        it("converts pure blue 0000ff", () => {
            expect(rgbHexToHs("0000ff")).toEqual({hue: 240, saturation: 100});
        });

        it("converts white ffffff", () => {
            expect(rgbHexToHs("ffffff")).toEqual({hue: 0, saturation: 0});
        });

        it("converts black 000000", () => {
            expect(rgbHexToHs("000000")).toEqual({hue: 0, saturation: 0});
        });

        it("converts yellow ffff00", () => {
            expect(rgbHexToHs("ffff00")).toEqual({hue: 60, saturation: 100});
        });

        it("converts cyan 00ffff", () => {
            expect(rgbHexToHs("00ffff")).toEqual({hue: 180, saturation: 100});
        });

        it("handles C4 default blue 0000ff", () => {
            const result = rgbHexToHs("0000ff");
            expect(result.hue).toBe(240);
            expect(result.saturation).toBe(100);
        });
    });

    describe("Color round-trip fidelity", () => {
        // For pure colors, HSV -> RGB -> HS should round-trip perfectly.
        const pureCases = [
            {name: "red", h: 0, s: 100, expected: "ff0000"},
            {name: "green", h: 120, s: 100, expected: "00ff00"},
            {name: "blue", h: 240, s: 100, expected: "0000ff"},
            {name: "yellow", h: 60, s: 100, expected: "ffff00"},
            {name: "cyan", h: 180, s: 100, expected: "00ffff"},
            {name: "magenta", h: 300, s: 100, expected: "ff00ff"},
            {name: "white", h: 0, s: 0, expected: "ffffff"},
        ];

        for (const {name, h, s, expected} of pureCases) {
            it(`${name}: HSV(${h}, ${s}) -> RGB -> HS preserves hue/saturation`, () => {
                const hex = hsvToRgbHex(h, s, 1);
                expect(hex).toBe(expected);
                const hs = rgbHexToHs(hex);
                expect(hs.hue).toBe(h);
                expect(hs.saturation).toBe(s);
            });
        }
    });

    describe("Sequence counter", () => {
        beforeEach(() => {
            resetSeqCounter(0);
        });

        it("starts from reset value and increments", () => {
            expect(nextSeq()).toBe("0001");
            expect(nextSeq()).toBe("0002");
            expect(nextSeq()).toBe("0003");
        });

        it("wraps around at 0xFFFF", () => {
            resetSeqCounter(0xfffe);
            expect(nextSeq()).toBe("ffff");
            expect(nextSeq()).toBe("0000");
            expect(nextSeq()).toBe("0001");
        });

        it("pads to 4 hex digits", () => {
            resetSeqCounter(0);
            expect(nextSeq()).toBe("0001");
            resetSeqCounter(0x00ff);
            expect(nextSeq()).toBe("0100");
        });

        it("getSeqCounter returns current value", () => {
            resetSeqCounter(42);
            expect(getSeqCounter()).toBe(42);
            nextSeq();
            expect(getSeqCounter()).toBe(43);
        });
    });

    describe("Protocol text formatting", () => {
        it("formatSetCommand creates 0s-prefixed command with CRLF", () => {
            expect(formatSetCommand("a9c8", "c4.dmx.led 01 03 ffffff")).toBe("0sa9c8 c4.dmx.led 01 03 ffffff\r\n");
        });

        it("formatGetCommand creates 0g-prefixed command with CRLF", () => {
            expect(formatGetCommand("0001", "c4.dmx.dim")).toBe("0g0001 c4.dmx.dim\r\n");
        });
    });

    describe("parseLedColorResponse", () => {
        it("extracts hex color from success response", () => {
            expect(parseLedColorResponse("0ra9c8 000 c4.dmx.led ffffff")).toBe("ffffff");
        });

        it("extracts hex color (lowercase)", () => {
            expect(parseLedColorResponse("0r0001 000 c4.dmx.led FF00CC")).toBe("ff00cc");
        });

        it("returns null for error response", () => {
            expect(parseLedColorResponse("0ra9c8 v01")).toBeNull();
        });

        it("returns null for null input", () => {
            expect(parseLedColorResponse(null)).toBeNull();
        });

        it("returns null for undefined input", () => {
            expect(parseLedColorResponse(undefined)).toBeNull();
        });

        it("returns null for empty string", () => {
            expect(parseLedColorResponse("")).toBeNull();
        });

        it("returns null for unrelated response", () => {
            expect(parseLedColorResponse("0r0001 000 c4.dmx.dim 01")).toBeNull();
        });
    });

    describe("parseParamResponse", () => {
        it("extracts a led param byte", () => {
            expect(parseParamResponse("led", "0ra9c8 000 c4.dmx.led 02")).toBe("02");
        });

        it("extracts a btn param byte", () => {
            expect(parseParamResponse("btn", "0r0001 000 c4.dmx.btn 03")).toBe("03");
        });

        it("normalizes a single hex digit to two digits", () => {
            expect(parseParamResponse("led", "0r0001 000 c4.dmx.led 2")).toBe("02");
        });

        it("lowercases uppercase hex", () => {
            expect(parseParamResponse("btn", "0r0001 000 c4.dmx.btn 0A")).toBe("0a");
        });

        it("does not match a 6-digit color response", () => {
            expect(parseParamResponse("led", "0r0001 000 c4.dmx.led ff0000")).toBeNull();
        });

        it("requires the matching command", () => {
            expect(parseParamResponse("btn", "0r0001 000 c4.dmx.led 02")).toBeNull();
            expect(parseParamResponse("led", "0r0001 000 c4.dmx.btn 03")).toBeNull();
        });

        it("returns null for error responses", () => {
            expect(parseParamResponse("led", "0ra9c8 e00")).toBeNull();
            expect(parseParamResponse("btn", "0ra9c8 v01")).toBeNull();
        });

        it("returns null for null, undefined and empty input", () => {
            expect(parseParamResponse("led", null)).toBeNull();
            expect(parseParamResponse("led", undefined)).toBeNull();
            expect(parseParamResponse("led", "")).toBeNull();
        });
    });

    describe("parseDimResponse", () => {
        it("extracts dim type 01 (forward-phase)", () => {
            expect(parseDimResponse("0ra9c8 000 c4.dmx.dim 01")).toBe("01");
        });

        it("extracts dim type 02 (reverse-phase)", () => {
            expect(parseDimResponse("0r0001 000 c4.dmx.dim 02")).toBe("02");
        });

        it("returns null for error response (n01)", () => {
            expect(parseDimResponse("0r0001 n01")).toBeNull();
        });

        it("returns null for null input", () => {
            expect(parseDimResponse(null)).toBeNull();
        });

        it("returns null for timeout (undefined)", () => {
            expect(parseDimResponse(undefined)).toBeNull();
        });

        it("returns null for empty string", () => {
            expect(parseDimResponse("")).toBeNull();
        });
    });

    describe("parseResponseSeq", () => {
        it("extracts sequence from response", () => {
            expect(parseResponseSeq("0ra9c8 000 c4.dmx.led ffffff")).toBe("a9c8");
        });

        it("extracts sequence from error response", () => {
            expect(parseResponseSeq("0r0001 v01")).toBe("0001");
        });

        it("returns null for telemetry (0t prefix)", () => {
            expect(parseResponseSeq("0t0001 sa c4.dmx.bp 01")).toBeNull();
        });

        it("returns null for set command (0s prefix)", () => {
            expect(parseResponseSeq("0s0001 c4.dmx.led 01 03 ffffff")).toBeNull();
        });

        it("returns null for empty string", () => {
            expect(parseResponseSeq("")).toBeNull();
        });
    });

    describe("parseButtonEvent", () => {
        it("parses button press (bp): wire 01 becomes button 2", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.bp 01")).toEqual({action: "button_2_press", buttonId: 2, type: "press"});
        });

        it("parses button press for wire 00: becomes button 1", () => {
            expect(parseButtonEvent("0ta9c8 sa c4.dmx.bp 00")).toEqual({action: "button_1_press", buttonId: 1, type: "press"});
        });

        it("parses button press for wire 05: becomes button 6", () => {
            expect(parseButtonEvent("0tffff sa c4.dmx.bp 05")).toEqual({action: "button_6_press", buttonId: 6, type: "press"});
        });

        it("parses click count (cc): wire 00 becomes button 1", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.cc 00 04")).toEqual({action: "button_1_click_4", buttonId: 1, clickCount: 4, type: "click"});
        });

        it("parses single click: wire 01 becomes button 2", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.cc 01 01")).toEqual({action: "button_2_click_1", buttonId: 2, clickCount: 1, type: "click"});
        });

        it("clamps click counts to the declared click_1..click_4 range", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.cc 00 07")).toEqual({action: "button_1_click_4", buttonId: 1, clickCount: 4, type: "click"});
            expect(parseButtonEvent("0t0001 sa c4.dmx.cc 00 00")).toEqual({action: "button_1_click_1", buttonId: 1, clickCount: 1, type: "click"});
            expect(parseButtonEvent("0tdc27 sa c4.dm.cc 00 ff")?.action).toBe("paddle_up_click_4");
            for (const action of [parseButtonEvent("0t0001 sa c4.dmx.cc 03 ff")?.action, parseButtonEvent("0tdc28 sa c4.dm.cc 01 09")?.action]) {
                expect(ACTION_VALUES).toContain(action);
            }
        });

        it("ignores a click count that isn't hex", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.cc 00 zz")).toBeNull();
        });

        it("parses scene change (sc): wire 02 becomes button 3", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.sc 02")).toEqual({action: "button_3_scene", buttonId: 3, type: "scene"});
        });

        it("parses hold (hc) as button_N_hold", () => {
            expect(parseButtonEvent("0t1153 sa c4.dmx.hc 01")).toEqual({action: "button_2_hold", buttonId: 2, type: "hold"});
        });

        it("parses hold end (he) as button_N_hold_release", () => {
            expect(parseButtonEvent("0t1157 sa c4.dmx.he 01")).toEqual({action: "button_2_hold_release", buttonId: 2, type: "hold_release"});
        });

        it("parses hold on a paddle half", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.hc 07")).toEqual({action: "paddle_up_hold", paddle: "paddle_up", type: "hold"});
            expect(parseButtonEvent("0t0001 sa c4.dmx.he 08")).toEqual({
                action: "paddle_down_hold_release",
                paddle: "paddle_down",
                type: "hold_release",
            });
        });

        it("ignores other h* messages", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.hx 01")).toBeNull();
        });

        it("returns null for response (0r)", () => {
            expect(parseButtonEvent("0r0001 000 c4.dmx.led ffffff")).toBeNull();
        });

        it("returns null for telemetry status (c4.dmx.ls)", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.ls 00 00 64 007a")).toBeNull();
        });

        it("returns null for empty string", () => {
            expect(parseButtonEvent("")).toBeNull();
        });

        it("returns null for non-C4 text", () => {
            expect(parseButtonEvent("hello world")).toBeNull();
        });
    });

    describe("parseButtonEvent: local load paddle", () => {
        beforeEach(() => {
            resetC4ButtonLogState();
            vi.spyOn(logger, "warning").mockImplementation(() => {});
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it("maps wire 07 press to paddle_up_press", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.bp 07")).toEqual({action: "paddle_up_press", paddle: "paddle_up", type: "press"});
        });

        it("maps wire 08 press to paddle_down_press", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.bp 08")).toEqual({action: "paddle_down_press", paddle: "paddle_down", type: "press"});
        });

        it("maps wire 07 scene to paddle_up_scene", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.sc 07")).toEqual({action: "paddle_up_scene", paddle: "paddle_up", type: "scene"});
        });

        it("maps wire 08 click count to paddle_down_click_2", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.cc 08 02")).toEqual({
                action: "paddle_down_click_2",
                paddle: "paddle_down",
                clickCount: 2,
                type: "click",
            });
        });

        it("button wire ids are unchanged and carry no paddle field", () => {
            const event = parseButtonEvent("0t0001 sa c4.dmx.bp 01");
            expect(event).toEqual({action: "button_2_press", buttonId: 2, type: "press"});
            expect(event?.paddle).toBeUndefined();
        });

        it("ignores an unknown wire id, logging it once", () => {
            // 0x06 is a gap between the button space (00-05) and the paddle space.
            const first = parseButtonEvent("0t0001 sa c4.dmx.bp 06");
            const second = parseButtonEvent("0t0002 sa c4.dmx.bp 06");
            // No action outside the frozen enum is published.
            expect(first).toBeNull();
            expect(second).toBeNull();
            // Logged exactly once.
            const unknownLogs = vi.mocked(logger.warning).mock.calls.filter((args) => String(args[0]).includes("Unknown wire id"));
            expect(unknownLogs).toHaveLength(1);
        });

        it("ignores a high unknown wire id (0x09), logging it as unknown", () => {
            const event = parseButtonEvent("0t0001 sa c4.dmx.bp 09");
            expect(event).toBeNull();
            expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("Unknown wire id"), expect.anything());
        });
    });

    describe("Legacy c4.dm. dialect (C4-DIM1-Z)", () => {
        // Frames captured from a C4-DIM1-Z (manufacturer 43981) on a ZBT-2:
        // top press ramps 0 -> 100%, bottom press ramps back to 0%.
        it("maps a top paddle press (b0c) to paddle_up_press", () => {
            expect(parseButtonEvent("0tdc23 sa c4.dm.b0c")).toEqual({action: "paddle_up_press", paddle: "paddle_up", type: "press"});
        });

        it("maps a bottom paddle press (b1c) to paddle_down_press", () => {
            expect(parseButtonEvent("0tdc27 sa c4.dm.b1c")).toEqual({action: "paddle_down_press", paddle: "paddle_down", type: "press"});
        });

        it("maps a hold-to-dim start (b1b) to paddle_down_press", () => {
            expect(parseButtonEvent("0tdc45 sa c4.dm.b1b")).toEqual({action: "paddle_down_press", paddle: "paddle_down", type: "press"});
        });

        it("leaves a hold-to-dim end (b1e) unmapped", () => {
            expect(parseButtonEvent("0tdc48 sa c4.dm.b1e")).toBeNull();
        });

        it("parses the hold-to-dim ramp levels", () => {
            expect(parseLoadStatus("0tdc44 sa c4.dm.t0c 62")).toEqual({level: 98});
            expect(parseLoadStatus("0tdc49 sa c4.dm.t0c 3c")).toEqual({level: 60});
        });

        it("maps legacy click counts to paddle click actions", () => {
            expect(parseButtonEvent("0tdc26 sa c4.dm.cc 00 01")).toEqual({
                action: "paddle_up_click_1",
                paddle: "paddle_up",
                clickCount: 1,
                type: "click",
            });
            expect(parseButtonEvent("0tdc2b sa c4.dm.cc 01 02")).toEqual({
                action: "paddle_down_click_2",
                paddle: "paddle_down",
                clickCount: 2,
                type: "click",
            });
        });

        it("ignores unknown legacy wire ids", () => {
            expect(parseButtonEvent("0t0001 sa c4.dm.b5c")).toBeNull();
            expect(parseButtonEvent("0t0001 sa c4.dm.cc 05 01")).toBeNull();
        });

        it("does not treat legacy level frames as button events", () => {
            expect(parseButtonEvent("0tdc24 sa c4.dm.t0c 05")).toBeNull();
        });

        it("parses legacy t0c ramp frames as load levels", () => {
            expect(parseLoadStatus("0tdc24 sa c4.dm.t0c 05")).toEqual({level: 5});
            expect(parseLoadStatus("0tdc25 sa c4.dm.t0c 64")).toEqual({level: 100});
            expect(parseLoadStatus("0tdc28 sa c4.dm.t0c 5d")).toEqual({level: 93});
            expect(parseLoadStatus("0tdc2c sa c4.dm.t0c 00")).toEqual({level: 0});
        });

        it("rejects out-of-range legacy levels", () => {
            expect(parseLoadStatus("0t0001 sa c4.dm.t0c 65")).toBeNull();
        });

        it("does not confuse the dmx dialect with the legacy one", () => {
            expect(parseButtonEvent("0t0001 sa c4.dmx.bp 00")).toEqual({action: "button_1_press", buttonId: 1, type: "press"});
            expect(parseLoadStatus("0t0001 sa c4.dmx.ls 00 00 64 0078")).toEqual({level: 100});
        });
    });

    describe("parseLoadStatus", () => {
        it("parses a ramp-up frame (04 hex) to level 4", () => {
            expect(parseLoadStatus("0t0001 sa c4.dmx.ls 00 00 04 0078 0000 0000")).toEqual({level: 4});
        });

        it("parses a mid-level frame (59 hex) to level 89", () => {
            expect(parseLoadStatus("0t0001 sa c4.dmx.ls 00 00 59 0078 0000")).toEqual({level: 89});
        });

        it("parses an off frame (00 hex) to level 0", () => {
            expect(parseLoadStatus("0t0001 sa c4.dmx.ls 00 00 00 0078")).toEqual({level: 0});
        });

        it("parses a full-on frame (64 hex) to level 100", () => {
            expect(parseLoadStatus("0t0001 sa c4.dmx.ls 00 00 64 0078")).toEqual({level: 100});
        });

        it("returns null for an out-of-range level (above 0x64)", () => {
            const spy = vi.spyOn(logger, "warning").mockImplementation(() => {});
            expect(parseLoadStatus("0t0001 sa c4.dmx.ls 00 00 ff 0078")).toBeNull();
            spy.mockRestore();
        });

        it("returns null for non-ls telemetry (button press)", () => {
            expect(parseLoadStatus("0t0001 sa c4.dmx.bp 01")).toBeNull();
        });

        it("returns null for garbage text", () => {
            expect(parseLoadStatus("hello world")).toBeNull();
        });
    });

    describe("parseLoadTelemetry", () => {
        it("decodes a captured dimmer frame", () => {
            expect(parseLoadTelemetry("0t6850 sa c4.dmx.ls 00 00 63 0079 0070 000d 000e 03aa 0000 0000")).toEqual({
                c4_load_voltage: 121,
                c4_load_current: 112,
                c4_load_power: 13,
                c4_load_apparent_power: 14,
                c4_load_power_factor: 0.938,
                c4_load_field_9: 0,
                c4_load_field_10: 0,
            });
        });

        it("keeps the unknown field from a captured relay frame", () => {
            expect(parseLoadTelemetry("0t6069 sa c4.dmx.ls 00 00 64 0081 00d2 0011 001b 0270 077c 0000")?.c4_load_field_9).toBe(1916);
        });

        it("ignores short frames and other telemetry", () => {
            expect(parseLoadTelemetry("0t0001 sa c4.dmx.ls 00 00 04 0078 0000 0000")).toBeNull();
            expect(parseLoadTelemetry("0t0001 sa c4.dmx.bp 01")).toBeNull();
        });
    });

    describe("parseDimmingWriteParam", () => {
        it("finds the parameter in a write and ignores anything else", () => {
            expect(parseDimmingWriteParam("c4.dm.tv 00 0A 000001f4")).toBe("0a");
            expect(parseDimmingWriteParam("c4.dm.tv 00 02")).toBeNull();
            expect(parseDimmingWriteParam("c4.dmx.led 01 03 ff0000")).toBeNull();
            // 07 isn't a dimming table parameter, so it has no c4_tv_* key.
            expect(parseDimmingWriteParam("c4.dm.tv 00 07 00000001")).toBeNull();
        });
    });

    describe("parseDimmingResponse", () => {
        it("decodes a reply and rejects anything else", () => {
            expect(parseDimmingResponse("0r62ac 000 c4.dm.tv 02ee")).toBe(750);
            expect(parseDimmingResponse("0r62ac n01")).toBeNull();
            expect(parseDimmingResponse(null)).toBeNull();
        });
    });

    describe("classifyDeviceType", () => {
        it("returns dimmer for dim type 01 (APD120 forward-phase)", () => {
            expect(classifyDeviceType("0r0001 000 c4.dmx.dim 01")).toBe("dimmer");
        });

        it("returns keypaddim for dim type 02 (KD120 reverse-phase)", () => {
            expect(classifyDeviceType("0r0001 000 c4.dmx.dim 02")).toBe("keypaddim");
        });

        it("returns keypad for null response (timeout)", () => {
            expect(classifyDeviceType(null)).toBe("keypad");
        });

        it("returns keypad for undefined response", () => {
            expect(classifyDeviceType(undefined)).toBe("keypad");
        });

        it("returns keypad for error response (n01)", () => {
            expect(classifyDeviceType("0r0001 n01")).toBe("keypad");
        });

        it("returns keypaddim for unknown dim type (future-proofing)", () => {
            expect(classifyDeviceType("0r0001 000 c4.dmx.dim 03")).toBe("keypaddim");
        });

        it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
            "never resolves the inherited property name %s, and doesn't take it as a dim answer",
            (code) => {
                expect(dimCodeType(code)).toBeUndefined();
                // Dim codes are two hex digits; anything else is no dim answer at all.
                expect(classifyDeviceType(`0r0001 000 c4.dmx.dim ${code}`)).toBe("keypad");
            },
        );
    });

    describe("getButtonsForDeviceType", () => {
        it("returns 2 buttons for dimmer (idx 2 and 5)", () => {
            const buttons = getButtonsForDeviceType("dimmer");
            expect(buttons).toHaveLength(2);
            expect(buttons[0].idx).toBe(2);
            expect(buttons[1].idx).toBe(5);
        });

        it("returns 6 buttons for keypaddim", () => {
            expect(getButtonsForDeviceType("keypaddim")).toHaveLength(6);
        });

        it("returns 6 buttons for keypad", () => {
            expect(getButtonsForDeviceType("keypad")).toHaveLength(6);
        });
    });

    describe("buildLedColorState", () => {
        it("builds flat hex attribute for white LED", () => {
            expect(buildLedColorState(2, "on", "ffffff").c4_led_2_on).toBe("ffffff");
        });

        it("builds flat hex attribute for black LED", () => {
            expect(buildLedColorState(5, "off", "000000").c4_led_5_off).toBe("000000");
        });

        it("builds flat hex attribute for blue LED", () => {
            expect(buildLedColorState(1, "off", "0000ff").c4_led_1_off).toBe("0000ff");
        });
    });

    describe("isValidColorHex", () => {
        it("accepts valid 6-digit lowercase hex", () => {
            expect(isValidColorHex("ff0000")).toBe(true);
            expect(isValidColorHex("000000")).toBe(true);
            expect(isValidColorHex("abcdef")).toBe(true);
        });

        it("rejects uppercase (must be lowercase)", () => {
            expect(isValidColorHex("FF0000")).toBe(false);
        });

        it("rejects 3-digit hex", () => {
            expect(isValidColorHex("fff")).toBe(false);
        });

        it("rejects 7-digit hex", () => {
            expect(isValidColorHex("ff00001")).toBe(false);
        });

        it("rejects hex with # prefix", () => {
            expect(isValidColorHex("#ff0000")).toBe(false);
        });

        it("rejects non-hex characters", () => {
            expect(isValidColorHex("gggggg")).toBe(false);
        });

        it("rejects empty string", () => {
            expect(isValidColorHex("")).toBe(false);
        });
    });

    describe("normalizeColorHex", () => {
        it("strips # prefix", () => {
            expect(normalizeColorHex("#ff0000")).toBe("ff0000");
        });

        it("lowercases uppercase hex", () => {
            expect(normalizeColorHex("FF00CC")).toBe("ff00cc");
        });

        it("handles already-normalized hex", () => {
            expect(normalizeColorHex("0000ff")).toBe("0000ff");
        });

        it("handles # + uppercase", () => {
            expect(normalizeColorHex("#FFFFFF")).toBe("ffffff");
        });
    });
});
