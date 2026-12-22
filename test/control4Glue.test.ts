/**
 * Tests for the Control4 glue layer: self-heal confidence model, active
 * probe campaign, debounced load-state publish and ZCL-read fallback,
 * startup arming, the raw fromZigbee handler, and the frozen MQTT
 * contract. Ported from the external converter's c4-self-heal,
 * c4-load-state, c4-state-read and c4-startup-arming suites.
 */

import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {definitions} from "../src/devices/control4";
import {prepareDefinition} from "../src/index";
import {
    ACTION_VALUES,
    applyC4Heal,
    applyC4Identity,
    applyC4ModelType,
    BEHAVIOR_FROM_FIRMWARE,
    C4_CONFIDENCE_ASSUMED,
    C4_CONFIDENCE_CONFIRMED,
    C4_DIMMING_PARAMS,
    C4_LOAD_STATE_DEBOUNCE_MS,
    C4_MAX_SILENT_PROBES,
    C4_MODEL_TYPES,
    C4_STATE_READ_DEBOUNCE_MS,
    c4ArmProbeOnStart,
    c4ModelType,
    classifyDimProbeResponse,
    detectDeviceType,
    effectiveConfidence,
    healTypeFromEvidence,
    isC4DimNegativeResponse,
    LED_MODE_FROM_FIRMWARE,
    modelDeviceType,
    parseC4Identity,
    parseLoadTelemetry,
    readC4Identity,
    readStoredSlotConfig,
    resetC4HealState,
    resolveC4PendingQuery,
    scheduleC4LoadStatePublish,
    scheduleC4ProbeCampaign,
    scheduleC4StateRead,
} from "../src/lib/control4";
import {logger} from "../src/lib/logger";
import type {KeyValue, Zh} from "../src/lib/types";
import {type C4ZclCommandOptions, c4WireBytes} from "./control4Wire";

interface MockEndpoint {
    // biome-ignore lint/style/useNamingConvention: mirrors the Zh.Endpoint field name
    ID: number;
    read: ReturnType<typeof vi.fn>;
    command: ReturnType<typeof vi.fn>;
}

interface MockDevice {
    ieeeAddr: string;
    meta: KeyValue;
    save: ReturnType<typeof vi.fn>;
    getEndpoint: ReturnType<typeof vi.fn>;
}

/** A tiny fake herdsman device with a spyable save(), a mutable meta, and one EP1. */
function makeDevice(ieeeAddr: string, meta: KeyValue = {}, opts: {readImpl?: () => Promise<KeyValue>} = {}): {device: MockDevice; ep1: MockEndpoint} {
    const ep1: MockEndpoint = {
        ID: 1,
        read: vi.fn(opts.readImpl ?? (async () => ({}))),
        command: vi.fn(async () => ({})),
    };
    const device: MockDevice = {
        ieeeAddr,
        meta: {...meta},
        save: vi.fn(),
        getEndpoint: vi.fn((id: number) => (id === 1 ? ep1 : undefined)),
    };
    return {device, ep1};
}

const asDevice = (d: MockDevice): Zh.Device => d as unknown as Zh.Device;

describe("Control4 glue", () => {
    beforeEach(() => {
        vi.spyOn(logger, "debug").mockImplementation(() => {});
        vi.spyOn(logger, "info").mockImplementation(() => {});
        vi.spyOn(logger, "warning").mockImplementation(() => {});
    });

    afterEach(() => {
        resetC4HealState();
        vi.restoreAllMocks();
    });

    describe("effectiveConfidence (backward compatibility)", () => {
        it("treats an explicit confirmed marker as confirmed", () => {
            expect(effectiveConfidence({c4_type_confidence: C4_CONFIDENCE_CONFIRMED})).toBe(C4_CONFIDENCE_CONFIRMED);
        });

        it("treats legacy state without a marker as assumed", () => {
            expect(effectiveConfidence({c4_device_type: "keypad"})).toBe(C4_CONFIDENCE_ASSUMED);
        });

        it("treats missing meta as assumed", () => {
            expect(effectiveConfidence(undefined)).toBe(C4_CONFIDENCE_ASSUMED);
        });
    });

    describe("healTypeFromEvidence (pure classification)", () => {
        it("dim code 01 heals a keypad to a dimmer", () => {
            expect(healTypeFromEvidence("keypad", {dimCode: "01"})).toBe("dimmer");
        });

        it("dim code 02 heals a keypad to a keypaddim", () => {
            expect(healTypeFromEvidence("keypad", {dimCode: "02"})).toBe("keypaddim");
        });

        it("an unknown nonzero dim code heals to keypaddim", () => {
            expect(healTypeFromEvidence("keypad", {dimCode: "07"})).toBe("keypaddim");
        });

        it("ls telemetry upgrades a keypad to keypaddim as the safe default", () => {
            expect(healTypeFromEvidence("keypad", {ls: true})).toBe("keypaddim");
        });

        it("ls telemetry upgrades an unclassified device to keypaddim", () => {
            expect(healTypeFromEvidence(undefined, {ls: true})).toBe("keypaddim");
        });

        it("ls telemetry never downgrades an existing dimmer", () => {
            expect(healTypeFromEvidence("dimmer", {ls: true})).toBeNull();
        });

        it("paddle telemetry upgrades a keypad to keypaddim", () => {
            expect(healTypeFromEvidence("keypad", {paddle: true})).toBe("keypaddim");
        });

        it("paddle telemetry upgrades an unclassified device to keypaddim", () => {
            expect(healTypeFromEvidence(undefined, {paddle: true})).toBe("keypaddim");
        });

        it("paddle telemetry never downgrades an existing dimmer", () => {
            expect(healTypeFromEvidence("dimmer", {paddle: true})).toBeNull();
        });

        it("paddle telemetry is a no-op on an existing keypaddim", () => {
            expect(healTypeFromEvidence("keypaddim", {paddle: true})).toBeNull();
        });

        it("a dim answer matching the current type is a no-op", () => {
            expect(healTypeFromEvidence("dimmer", {dimCode: "01"})).toBeNull();
        });

        it("empty (non-load) evidence never reclassifies", () => {
            expect(healTypeFromEvidence("keypad", {})).toBeNull();
        });

        it.each(["constructor", "__proto__", "toString"])(
            "heals an inherited property name %s as an unlisted code, never to an inherited value",
            (code) => {
                expect(healTypeFromEvidence("keypad", {dimCode: code})).toBe("keypaddim");
            },
        );

        it("stores a plain type string when a dim answer names an inherited property", () => {
            const {device} = makeDevice("0x0A0C", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_ASSUMED});

            const state = applyC4Heal(asDevice(device), "keypad", {dimCode: "constructor"}, vi.fn());

            expect(state?.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_device_type).toBe("keypaddim");
        });
    });

    describe("classifyDimProbeResponse / isC4DimNegativeResponse", () => {
        it("classifies a dim code answer as heal", () => {
            expect(classifyDimProbeResponse("0r0001 000 c4.dmx.dim 02")).toEqual({kind: "heal", dimCode: "02"});
        });

        it("classifies an explicit n01 answer as negative", () => {
            expect(classifyDimProbeResponse("0r0001 n01")).toEqual({kind: "negative"});
        });

        it("classifies a v01 error form as negative", () => {
            expect(classifyDimProbeResponse("0r0001 v01")).toEqual({kind: "negative"});
        });

        it("classifies null (timeout) as silent", () => {
            expect(classifyDimProbeResponse(null)).toEqual({kind: "silent"});
        });

        it("classifies unrelated text as silent", () => {
            expect(classifyDimProbeResponse("0r0001 000 c4.dmx.led ffffff")).toEqual({kind: "silent"});
        });

        it("isC4DimNegativeResponse accepts n01 and v-forms only", () => {
            expect(isC4DimNegativeResponse("0r0001 n01")).toBe(true);
            expect(isC4DimNegativeResponse("0r0001 v01")).toBe(true);
            expect(isC4DimNegativeResponse("0r0001 000 c4.dmx.dim 01")).toBe(false);
            expect(isC4DimNegativeResponse(null)).toBe(false);
        });
    });

    describe("applyC4Heal (passive self-heal)", () => {
        it("heals an assumed keypad to keypaddim on ls telemetry", () => {
            const {device} = makeDevice("0x0A01", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_ASSUMED});
            const publish = vi.fn();

            const state = applyC4Heal(asDevice(device), "keypad", {ls: true}, publish);

            expect(state?.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
            expect(device.save).toHaveBeenCalled();
            expect(publish).toHaveBeenCalledWith(expect.objectContaining({c4_device_type: "keypaddim"}));
            expect((state?.c4_detect_result as KeyValue | undefined)?.healed).toBe(true);
        });

        it("heals an assumed keypad to dimmer on a dim answer of 01", () => {
            const {device} = makeDevice("0x0A02", {c4_device_type: "keypad"});

            const state = applyC4Heal(asDevice(device), "keypad", {dimCode: "01"}, vi.fn());

            expect(state?.c4_device_type).toBe("dimmer");
            expect(device.meta.c4_device_type).toBe("dimmer");
            expect(device.meta.c4_dim_code).toBe("01");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
        });

        it("heals a legacy keypad that has no confidence marker", () => {
            const {device} = makeDevice("0x0A04", {c4_device_type: "keypad"});
            expect(effectiveConfidence(device.meta)).toBe(C4_CONFIDENCE_ASSUMED);

            const state = applyC4Heal(asDevice(device), "keypad", {ls: true}, vi.fn());

            expect(state?.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
        });

        it("does not reclassify a confirmed keypad on non-load evidence", () => {
            const {device} = makeDevice("0x0A05", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});
            const publish = vi.fn();

            const state = applyC4Heal(asDevice(device), "keypad", {}, publish);

            expect(state).toBeNull();
            expect(device.meta.c4_device_type).toBe("keypad");
            expect(publish).not.toHaveBeenCalled();
        });

        it("is idempotent once a device is confirmed at the target type", () => {
            const {device} = makeDevice("0x0A06", {c4_device_type: "keypaddim", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});
            const publish = vi.fn();

            const state = applyC4Heal(asDevice(device), "keypaddim", {ls: true}, publish);

            expect(state).toBeNull();
            expect(publish).not.toHaveBeenCalled();
        });

        it("heals an assumed keypad to keypaddim on paddle telemetry", () => {
            const {device} = makeDevice("0x0A07", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_ASSUMED});
            const publish = vi.fn();

            const state = applyC4Heal(asDevice(device), "keypad", {paddle: true}, publish);

            expect(state?.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
            expect((state?.c4_detect_result as KeyValue | undefined)?.evidence).toContain("paddle");
            expect(publish).toHaveBeenCalledWith(expect.objectContaining({c4_device_type: "keypaddim"}));
        });

        it("names legacy c4.dm. frames as the heal evidence", () => {
            const {device: paddleDevice} = makeDevice("0x0A0A", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_ASSUMED});
            const paddleState = applyC4Heal(asDevice(paddleDevice), "keypad", {paddle: true, legacy: true}, vi.fn());
            expect((paddleState?.c4_detect_result as KeyValue | undefined)?.evidence).toBe("legacy c4.dm. paddle telemetry");

            const {device: loadDevice} = makeDevice("0x0A0B", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_ASSUMED});
            const loadState = applyC4Heal(asDevice(loadDevice), "keypad", {ls: true, legacy: true}, vi.fn());
            expect((loadState?.c4_detect_result as KeyValue | undefined)?.evidence).toBe("legacy c4.dm.t0c load telemetry");
        });

        it("paddle telemetry does not downgrade an existing dimmer", () => {
            const {device} = makeDevice("0x0A08", {c4_device_type: "dimmer", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});
            const publish = vi.fn();

            const state = applyC4Heal(asDevice(device), "dimmer", {paddle: true}, publish);

            expect(state).toBeNull();
            expect(device.meta.c4_device_type).toBe("dimmer");
            expect(publish).not.toHaveBeenCalled();
        });
    });

    describe("scheduleC4ProbeCampaign (active self-heal)", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            resetC4HealState();
            vi.runOnlyPendingTimers();
            vi.useRealTimers();
        });

        it("confirms a true keypad after 3 silent probes and stops", async () => {
            const {device} = makeDevice("0x0C01", {c4_device_type: "keypad"});
            const publish = vi.fn();
            const probeFn = vi.fn(async () => null); // always silent

            scheduleC4ProbeCampaign(asDevice(device), "keypad", publish, {
                probeFn,
                random: () => 0, // fire the first probe immediately
                initialMaxMs: 60000,
                backoffMs: 1000,
            });

            // Drive the whole campaign: jittered start, then two backoff gaps.
            await vi.advanceTimersByTimeAsync(0);
            await vi.advanceTimersByTimeAsync(1000);
            await vi.advanceTimersByTimeAsync(2000);

            expect(probeFn).toHaveBeenCalledTimes(C4_MAX_SILENT_PROBES);
            expect(device.meta.c4_device_type).toBe("keypad");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);

            // No further probes after confirmation.
            await vi.advanceTimersByTimeAsync(60000);
            expect(probeFn).toHaveBeenCalledTimes(C4_MAX_SILENT_PROBES);
        });

        it("never probes a confirmed keypad", async () => {
            const {device} = makeDevice("0x0C05", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});
            const probeFn = vi.fn(async () => null);

            scheduleC4ProbeCampaign(asDevice(device), "keypad", vi.fn(), {probeFn});
            await vi.advanceTimersByTimeAsync(120000);

            expect(probeFn).not.toHaveBeenCalled();
        });

        it("never probes a load-bearing device", async () => {
            const {device} = makeDevice("0x0C06", {c4_device_type: "dimmer"});
            const probeFn = vi.fn(async () => null);

            scheduleC4ProbeCampaign(asDevice(device), "dimmer", vi.fn(), {probeFn});
            await vi.advanceTimersByTimeAsync(120000);

            expect(probeFn).not.toHaveBeenCalled();
        });

        it("a dim answer during the campaign heals and stops probing", async () => {
            const {device} = makeDevice("0x0C02", {c4_device_type: "keypad"});
            const publish = vi.fn();
            const probeFn = vi.fn(async () => "02"); // device answers: it has a load

            scheduleC4ProbeCampaign(asDevice(device), "keypad", publish, {probeFn, random: () => 0, backoffMs: 1000});

            await vi.advanceTimersByTimeAsync(0);

            expect(device.meta.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);

            // Campaign is over; no more probes.
            await vi.advanceTimersByTimeAsync(60000);
            expect(probeFn).toHaveBeenCalledTimes(1);
        });

        it("confirms immediately on an explicit n01 answer (skips the silent budget)", async () => {
            const {device} = makeDevice("0x0C07", {c4_device_type: "keypad"});
            const publish = vi.fn();
            const probeFn = vi.fn(async () => classifyDimProbeResponse("0r0001 n01"));

            scheduleC4ProbeCampaign(asDevice(device), "keypad", publish, {probeFn, random: () => 0, backoffMs: 1000});

            await vi.advanceTimersByTimeAsync(0);

            expect(probeFn).toHaveBeenCalledTimes(1);
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
            expect(publish).toHaveBeenCalledWith(
                expect.objectContaining({c4_detect_result: expect.objectContaining({evidence: "explicit n01 answer"})}),
            );

            // No second probe.
            await vi.advanceTimersByTimeAsync(120000);
            expect(probeFn).toHaveBeenCalledTimes(1);
        });

        it("only starts one campaign per device per process", async () => {
            const {device} = makeDevice("0x0C03", {c4_device_type: "keypad"});
            const probeFn = vi.fn(async () => null);

            scheduleC4ProbeCampaign(asDevice(device), "keypad", vi.fn(), {probeFn, random: () => 0, backoffMs: 1000});
            // A second call while the first campaign is live must be a no-op.
            scheduleC4ProbeCampaign(asDevice(device), "keypad", vi.fn(), {probeFn, random: () => 0, backoffMs: 1000});

            await vi.advanceTimersByTimeAsync(0);
            expect(probeFn).toHaveBeenCalledTimes(1);
        });

        it("spaces silent probes with exponentially growing gaps", async () => {
            const {device} = makeDevice("0x0C0F", {c4_device_type: "keypad"});
            const probeFn = vi.fn(async () => null);

            scheduleC4ProbeCampaign(asDevice(device), "keypad", vi.fn(), {
                probeFn,
                random: () => 0, // deterministic: first probe at t=0
                initialMaxMs: 60000,
                backoffMs: 1000,
            });

            // First probe fires immediately (jitter = 0).
            await vi.advanceTimersByTimeAsync(0);
            expect(probeFn).toHaveBeenCalledTimes(1);

            // Second probe is one backoff unit later; not before.
            await vi.advanceTimersByTimeAsync(999);
            expect(probeFn).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(probeFn).toHaveBeenCalledTimes(2);

            // Third probe is two backoff units later (the gap grew).
            await vi.advanceTimersByTimeAsync(1999);
            expect(probeFn).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(1);
            expect(probeFn).toHaveBeenCalledTimes(3);
        });

        it("resumes the silent count from persisted meta after a restart", async () => {
            // A device that has already gone silent twice before restart.
            const {device} = makeDevice("0x0C04", {c4_device_type: "keypad", c4_silent_probes: 2});
            const probeFn = vi.fn(async () => null);

            scheduleC4ProbeCampaign(asDevice(device), "keypad", vi.fn(), {probeFn, random: () => 0, backoffMs: 1000});

            // One more silent probe should be enough to confirm (2 + 1 == 3).
            await vi.advanceTimersByTimeAsync(0);

            expect(probeFn).toHaveBeenCalledTimes(1);
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
        });
    });

    describe("c4ArmProbeOnStart (startup arming)", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            resetC4HealState();
            vi.runOnlyPendingTimers();
            vi.useRealTimers();
        });

        it("arms a campaign for an assumed keypad at startup", async () => {
            const {device} = makeDevice("0x0D01", {c4_device_type: "keypad"});
            const probeFn = vi.fn(async () => null);

            c4ArmProbeOnStart(asDevice(device), {}, {probeFn, random: () => 0, backoffMs: 1000});

            await vi.advanceTimersByTimeAsync(0);
            expect(probeFn).toHaveBeenCalledTimes(1);
        });

        it("treats an absent classification as an assumed keypad", async () => {
            const {device} = makeDevice("0x0D02", {});
            const probeFn = vi.fn(async () => null);

            c4ArmProbeOnStart(asDevice(device), undefined, {probeFn, random: () => 0, backoffMs: 1000});

            await vi.advanceTimersByTimeAsync(0);
            expect(probeFn).toHaveBeenCalledTimes(1);
        });

        it("never arms for a confirmed keypad", async () => {
            const {device} = makeDevice("0x0D03", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});
            const probeFn = vi.fn(async () => null);

            c4ArmProbeOnStart(asDevice(device), {}, {probeFn});
            await vi.advanceTimersByTimeAsync(120000);
            expect(probeFn).not.toHaveBeenCalled();
        });

        it("never arms for a load type from published state", async () => {
            const {device} = makeDevice("0x0D04", {});
            const probeFn = vi.fn(async () => null);

            c4ArmProbeOnStart(asDevice(device), {c4_device_type: "dimmer"}, {probeFn});
            await vi.advanceTimersByTimeAsync(120000);
            expect(probeFn).not.toHaveBeenCalled();
        });

        it("startup and fz-side arming are idempotent (one campaign)", async () => {
            const {device} = makeDevice("0x0D05", {c4_device_type: "keypad"});
            const probeFn = vi.fn(async () => null);

            c4ArmProbeOnStart(asDevice(device), {}, {probeFn, random: () => 0, backoffMs: 1000});
            scheduleC4ProbeCampaign(asDevice(device), "keypad", vi.fn(), {probeFn, random: () => 0, backoffMs: 1000});

            await vi.advanceTimersByTimeAsync(0);
            expect(probeFn).toHaveBeenCalledTimes(1);
        });
    });

    describe("scheduleC4LoadStatePublish (ls telemetry sync)", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.runOnlyPendingTimers();
            vi.useRealTimers();
        });

        it("exports a positive debounce delay", () => {
            expect(C4_LOAD_STATE_DEBOUNCE_MS).toBeGreaterThan(0);
        });

        it("publishes ON with scaled brightness for a mid level (19 -> 48)", async () => {
            const {device} = makeDevice("0x0101");
            const publish = vi.fn();

            scheduleC4LoadStatePublish(asDevice(device), 19, publish);

            expect(publish).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(C4_LOAD_STATE_DEBOUNCE_MS);

            expect(publish).toHaveBeenCalledTimes(1);
            expect(publish).toHaveBeenCalledWith({state: "ON", brightness: 48});
        });

        it("publishes OFF without any brightness key for level 0", async () => {
            const {device} = makeDevice("0x0102");
            const publish = vi.fn();

            scheduleC4LoadStatePublish(asDevice(device), 0, publish);
            await vi.advanceTimersByTimeAsync(C4_LOAD_STATE_DEBOUNCE_MS);

            expect(publish).toHaveBeenCalledTimes(1);
            const payload = publish.mock.calls[0][0];
            expect(payload).toEqual({state: "OFF"});
            expect(payload).not.toHaveProperty("brightness");
        });

        it("coalesces a dim-ramp burst into one publish with the final level", async () => {
            const {device} = makeDevice("0x0103");
            const publish = vi.fn();

            // A burst of ls frames 200 ms apart, ending at level 0 (turned off).
            const levels = [4, 20, 89, 51, 33, 0];
            for (const lvl of levels) {
                scheduleC4LoadStatePublish(asDevice(device), lvl, publish);
                await vi.advanceTimersByTimeAsync(200);
            }

            // Still within the debounce window after the last frame.
            expect(publish).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(C4_LOAD_STATE_DEBOUNCE_MS);

            expect(publish).toHaveBeenCalledTimes(1);
            expect(publish).toHaveBeenCalledWith({state: "OFF"});
        });

        it("publishes once per quiet window at real ls ramp cadence", async () => {
            const {device} = makeDevice("0x0104");
            const publish = vi.fn();

            // Field data: real ls inter-frame gaps during a ramp are 500 to
            // 1500 ms, so each 900 ms gap exceeds the 500 ms quiet window and
            // the ramp yields MULTIPLE publishes (one per frame), not one.
            const levels = [21, 54, 89, 100];
            for (const lvl of levels) {
                scheduleC4LoadStatePublish(asDevice(device), lvl, publish);
                await vi.advanceTimersByTimeAsync(900);
            }

            expect(publish).toHaveBeenCalledTimes(levels.length);
            expect(publish).toHaveBeenNthCalledWith(1, {state: "ON", brightness: Math.round((21 * 255) / 100)});
            expect(publish).toHaveBeenNthCalledWith(2, {state: "ON", brightness: Math.round((54 * 255) / 100)});
            expect(publish).toHaveBeenNthCalledWith(3, {state: "ON", brightness: Math.round((89 * 255) / 100)});
            // The final settled level is always published as the last call.
            expect(publish).toHaveBeenLastCalledWith({state: "ON", brightness: 255});
        });

        it("debounces and publishes two devices independently", async () => {
            const a = makeDevice("0x01AA");
            const b = makeDevice("0x01BB");
            const publishA = vi.fn();
            const publishB = vi.fn();

            scheduleC4LoadStatePublish(asDevice(a.device), 100, publishA);
            await vi.advanceTimersByTimeAsync(200);
            scheduleC4LoadStatePublish(asDevice(b.device), 50, publishB);

            // Advance so device A's window elapses but device B's does not.
            await vi.advanceTimersByTimeAsync(C4_LOAD_STATE_DEBOUNCE_MS - 200);
            expect(publishA).toHaveBeenCalledTimes(1);
            expect(publishA).toHaveBeenCalledWith({state: "ON", brightness: 255});
            expect(publishB).not.toHaveBeenCalled();

            // Finish device B's window.
            await vi.advanceTimersByTimeAsync(200);
            expect(publishB).toHaveBeenCalledTimes(1);
            expect(publishB).toHaveBeenCalledWith({state: "ON", brightness: 128});
        });
    });

    describe("scheduleC4StateRead (manual paddle sync fallback)", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.runOnlyPendingTimers();
            vi.useRealTimers();
        });

        it("exports a positive debounce delay", () => {
            expect(C4_STATE_READ_DEBOUNCE_MS).toBeGreaterThan(0);
        });

        it("a single event reads genOnOff + genLevelCtrl on EP1 after the delay", async () => {
            const {device, ep1} = makeDevice("0x0001");

            scheduleC4StateRead(asDevice(device), "dimmer");

            // Nothing fires before the debounce window elapses.
            await vi.advanceTimersByTimeAsync(C4_STATE_READ_DEBOUNCE_MS - 1);
            expect(ep1.read).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(1);

            expect(ep1.read).toHaveBeenCalledTimes(2);
            expect(ep1.read).toHaveBeenNthCalledWith(1, "genOnOff", ["onOff"]);
            expect(ep1.read).toHaveBeenNthCalledWith(2, "genLevelCtrl", ["currentLevel"]);
        });

        it("coalesces a burst of events into exactly one read", async () => {
            const {device, ep1} = makeDevice("0x0002");

            // Five events 100 ms apart, simulating a dimmer paddle hold.
            for (let i = 0; i < 5; i++) {
                scheduleC4StateRead(asDevice(device), "keypaddim");
                await vi.advanceTimersByTimeAsync(100);
            }

            // Still within the debounce window after the last event.
            expect(ep1.read).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(C4_STATE_READ_DEBOUNCE_MS);

            // One read of each attribute, not five.
            expect(ep1.read).toHaveBeenCalledTimes(2);
        });

        it("never reads for a pure keypad (no load)", async () => {
            const {device, ep1} = makeDevice("0x0003");

            scheduleC4StateRead(asDevice(device), "keypad");
            await vi.advanceTimersByTimeAsync(C4_STATE_READ_DEBOUNCE_MS * 2);

            expect(ep1.read).not.toHaveBeenCalled();
            expect(device.getEndpoint).not.toHaveBeenCalled();
        });

        it("reads when the device type is unknown (absent)", async () => {
            const {device, ep1} = makeDevice("0x0004");

            scheduleC4StateRead(asDevice(device), undefined);
            await vi.advanceTimersByTimeAsync(C4_STATE_READ_DEBOUNCE_MS);

            expect(ep1.read).toHaveBeenCalledTimes(2);
        });

        it("swallows a read failure without throwing", async () => {
            const {device, ep1} = makeDevice(
                "0x0005",
                {},
                {
                    readImpl: () => Promise.reject(new Error("device unreachable")),
                },
            );

            expect(() => scheduleC4StateRead(asDevice(device), "dimmer")).not.toThrow();

            let drainError: unknown;
            try {
                await vi.advanceTimersByTimeAsync(C4_STATE_READ_DEBOUNCE_MS);
            } catch (err) {
                drainError = err;
            }
            expect(drainError).toBeUndefined();

            // Both reads were attempted even though the first rejected.
            expect(ep1.read).toHaveBeenCalledTimes(2);
        });

        it("suppresses the ZCL read when an ls frame arrives before it fires", async () => {
            const {device, ep1} = makeDevice("0x0201");

            // A button event schedules the fallback read.
            scheduleC4StateRead(asDevice(device), "dimmer");

            // An ls frame arrives before the read timer fires.
            await vi.advanceTimersByTimeAsync(100);
            scheduleC4LoadStatePublish(asDevice(device), 42, vi.fn());

            // Let the read window fully elapse.
            await vi.advanceTimersByTimeAsync(C4_STATE_READ_DEBOUNCE_MS);

            // The read was skipped in favor of the ls-telemetry publish.
            expect(ep1.read).not.toHaveBeenCalled();
        });

        it("debounces two devices independently", async () => {
            const a = makeDevice("0xAAAA");
            const b = makeDevice("0xBBBB");

            scheduleC4StateRead(asDevice(a.device), "dimmer");
            await vi.advanceTimersByTimeAsync(400);
            scheduleC4StateRead(asDevice(b.device), "dimmer");

            // Advance so device A's window elapses but device B's does not.
            await vi.advanceTimersByTimeAsync(C4_STATE_READ_DEBOUNCE_MS - 400);
            expect(a.ep1.read).toHaveBeenCalledTimes(2);
            expect(b.ep1.read).not.toHaveBeenCalled();

            // Finish device B's window.
            await vi.advanceTimersByTimeAsync(400);
            expect(b.ep1.read).toHaveBeenCalledTimes(2);
        });
    });

    describe("fzControl4Response (raw handler behavior)", () => {
        // biome-ignore lint/suspicious/noExplicitAny: mock plumbing for the fz convert signature
        type AnyFn = (...args: any[]) => any;
        const definition = definitions[0];
        const fzConvert = (definition.fromZigbee as unknown as [{convert: AnyFn}])[0].convert;

        function convert(text: string, device: MockDevice, state: KeyValue = {}): Promise<KeyValue | undefined> {
            const msg = {
                data: Buffer.from(text, "ascii"),
                endpoint: {ID: 197},
                device,
                type: "raw",
                cluster: "genPowerCfg",
            };
            return fzConvert(definition, msg, vi.fn(), {}, {state, device});
        }

        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            resetC4HealState();
            vi.runOnlyPendingTimers();
            vi.useRealTimers();
        });

        it("publishes action for a button press and echoes c4_response", async () => {
            const {device} = makeDevice("0x0E01", {c4_device_type: "keypaddim", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});

            const result = await convert("0t0001 sa c4.dmx.bp 01", device);

            expect(result?.action).toBe("button_2_press");
            expect(result?.c4_response).toBe("0t0001 sa c4.dmx.bp 01");
            expect(result?.c4_response_ep).toBe(197);
        });

        it("sends no genOnOff command on a press with a cached load behavior (firmware owns the load)", async () => {
            const {device, ep1} = makeDevice("0x0E06", {c4_device_type: "keypaddim", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});

            const result = await convert("0t0001 sa c4.dmx.bp 00", device, {button_1_behavior: "toggle_load"});

            expect(result?.action).toBe("button_1_press");
            expect(ep1.command).not.toHaveBeenCalled();
        });

        it("mutes c4_response for unsolicited ls telemetry (only state fields flow)", async () => {
            const {device} = makeDevice("0x0E02", {c4_device_type: "keypaddim", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});

            const result = await convert("0t0001 sa c4.dmx.ls 00 00 32 0078", device);

            expect(result).toBeDefined();
            expect(result).not.toHaveProperty("c4_response");
            expect(result).not.toHaveProperty("c4_response_ep");
        });

        it("keeps c4_response for query responses (0r form)", async () => {
            const {device} = makeDevice("0x0E03", {c4_device_type: "keypaddim", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});

            const result = await convert("0r0001 000 c4.dmx.led ffffff", device);

            expect(result?.c4_response).toBe("0r0001 000 c4.dmx.led ffffff");
        });

        it("heals an assumed keypad to keypaddim on a paddle event", async () => {
            const {device} = makeDevice("0x0E04", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_ASSUMED});

            const result = await convert("0t0001 sa c4.dmx.bp 07", device, {c4_device_type: "keypad"});

            expect(result?.action).toBe("paddle_up_press");
            expect(result?.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_device_type).toBe("keypaddim");
        });

        it("heals on a dim answer arriving as a raw response", async () => {
            const {device} = makeDevice("0x0E05", {c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_ASSUMED});

            const result = await convert("0r0001 000 c4.dmx.dim 02", device, {c4_device_type: "keypad"});

            expect(result?.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
        });
    });

    describe("readStoredSlotConfig / c4_verify_slot (read-back verification)", () => {
        // biome-ignore lint/suspicious/noExplicitAny: mock plumbing for the tz convert signature
        type AnyFn = (...args: any[]) => any;
        const definition = definitions[0];
        const tzVerify = (definition.toZigbee ?? []).find((tz) => tz.key?.includes("c4_verify_slot"));
        const convertSet = tzVerify?.convertSet as AnyFn;

        /** Answer body (without the "0r<seq> " prefix) per query body, or null for silence. */
        type C4Responder = (cmdBody: string) => string | null;

        /** Slot 3 (wire id 02) fully readable: red on, black off, push_release, keypad. */
        const slot3Answers: Record<string, string> = {
            "c4.dmx.led 02 03": "000 c4.dmx.led ff0000",
            "c4.dmx.led 02 04": "000 c4.dmx.led 000000",
            "c4.dmx.led 02 01": "000 c4.dmx.led 02",
            "c4.dmx.btn 02 01": "000 c4.dmx.btn 03",
        };

        /**
         * A device whose EP1 answers C4 queries through the real pending-query
         * machinery: zclCommand parses the outgoing "0g<seq> <body>" frame and
         * resolves it on a microtask, like a response arriving from EP 197.
         */
        function makeRespondingDevice(ieeeAddr: string, respond: C4Responder): {device: MockDevice; sent: string[]} {
            const sent: string[] = [];
            const ep1 = {
                ID: 1,
                read: vi.fn(async () => ({})),
                command: vi.fn(async () => ({})),
                zclCommand: vi.fn((cluster: number, command: unknown, payload: unknown, options: C4ZclCommandOptions): Promise<void> => {
                    const data = c4WireBytes(cluster, command, payload, options);
                    const text = data.toString("ascii").trim();
                    const match = text.match(/^0g(\w{4}) (.+)$/);
                    if (match) {
                        const [, seq, cmdBody] = match;
                        sent.push(cmdBody);
                        const answer = respond(cmdBody);
                        // null answer = silence: let the query time out
                        if (answer !== null) {
                            queueMicrotask(() => resolveC4PendingQuery(seq, `0r${seq} ${answer}`, ieeeAddr));
                        }
                    }
                    return Promise.resolve();
                }),
            };
            const device: MockDevice = {
                ieeeAddr,
                meta: {},
                save: vi.fn(),
                getEndpoint: vi.fn((id: number) => (id === 1 ? (ep1 as unknown as MockEndpoint) : undefined)),
            };
            return {device, sent};
        }

        it("reads one slot as the exact state keys the integration ingests", async () => {
            const {device, sent} = makeRespondingDevice("0x0F01", (cmd) => slot3Answers[cmd] ?? null);

            const state = await readStoredSlotConfig(asDevice(device), 3);

            expect(state).toEqual({
                c4_led_3_on: "ff0000",
                c4_led_3_off: "000000",
                button_3_led_mode: "push_release",
                button_3_behavior: "keypad",
            });
            // Slot 3 is wire id 02; behavior comes from btn param 01.
            expect(sent).toEqual(["c4.dmx.led 02 03", "c4.dmx.led 02 04", "c4.dmx.led 02 01", "c4.dmx.btn 02 01"]);
        });

        it("omits keys whose read timed out instead of reporting them as drift", async () => {
            vi.useFakeTimers();
            try {
                const {device} = makeRespondingDevice("0x0F02", (cmd) => (cmd === "c4.dmx.btn 02 01" ? null : (slot3Answers[cmd] ?? null)));

                const promise = readStoredSlotConfig(asDevice(device), 3);
                await vi.advanceTimersByTimeAsync(10000);
                const state = await promise;

                expect(state).toEqual({
                    c4_led_3_on: "ff0000",
                    c4_led_3_off: "000000",
                    button_3_led_mode: "push_release",
                });
            } finally {
                vi.runOnlyPendingTimers();
                vi.useRealTimers();
            }
        });

        it("publishes an unmapped firmware value raw so it mismatches loudly", async () => {
            const answers = {...slot3Answers, "c4.dmx.btn 02 01": "000 c4.dmx.btn 05"};
            const {device} = makeRespondingDevice("0x0F03", (cmd) => answers[cmd] ?? null);

            const state = await readStoredSlotConfig(asDevice(device), 3);

            expect(state.button_3_behavior).toBe("05");
            expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("unknown value 05"), "zhc:control4");
        });

        it("rejects out-of-range slot ids", async () => {
            const {device} = makeRespondingDevice("0x0F04", () => null);
            await expect(readStoredSlotConfig(asDevice(device), 0)).rejects.toThrow("Invalid slot id");
            await expect(readStoredSlotConfig(asDevice(device), 7)).rejects.toThrow("Invalid slot id");
        });

        it("c4_cmd publishes the read-back of a dimming write only", async () => {
            const convertCmd = (definition.toZigbee ?? []).find((tz) => tz.key?.includes("c4_cmd"))?.convertSet as AnyFn;
            const {device} = makeRespondingDevice("0x0F06", (cmd) => (cmd === "c4.dm.tv 00 02" ? "000 c4.dm.tv 01f4" : null));
            const publish = vi.fn();
            const meta = {device: asDevice(device), publish, state: {}, message: {}};

            await convertCmd(undefined, "c4_cmd", "c4.dm.tv 00 02 000001f4", meta);
            expect(publish).toHaveBeenCalledExactlyOnceWith({c4_tv_02: 500});

            publish.mockClear();
            await convertCmd(undefined, "c4_cmd", "c4.dmx.led 01 03 ff0000", meta);
            expect(publish).not.toHaveBeenCalled();
        });

        it("c4_cmd skips the publish when a dimming read-back gets no reply", async () => {
            const convertCmd = (definition.toZigbee ?? []).find((tz) => tz.key?.includes("c4_cmd"))?.convertSet as AnyFn;
            const {device} = makeRespondingDevice("0x0F07", () => null);
            const publish = vi.fn();

            await convertCmd(undefined, "c4_cmd", "c4.dm.tv 00 02 000001f4", {device: asDevice(device), publish, state: {}, message: {}});
            expect(publish).not.toHaveBeenCalled();
        });

        it("c4_read_dimming publishes every answered parameter", async () => {
            const convertRead = (definition.toZigbee ?? []).find((tz) => tz.key?.includes("c4_read_dimming"))?.convertSet as AnyFn;
            const {device} = makeRespondingDevice("0x0F07", () => "000 c4.dm.tv 0064");
            const publish = vi.fn();

            await convertRead(undefined, "c4_read_dimming", true, {device: asDevice(device), publish, state: {}, message: {}});

            expect(Object.keys(publish.mock.calls[0][0])).toHaveLength(9);
            expect(publish.mock.calls[0][0].c4_tv_0a).toBe(100);
        });

        it("tz publishes observed values with the marker, then clears the marker", async () => {
            const {device} = makeRespondingDevice("0x0F05", (cmd) => slot3Answers[cmd] ?? null);
            const publish = vi.fn();

            await convertSet(undefined, "c4_verify_slot", 3, {device: asDevice(device), publish, state: {}, message: {c4_verify_slot: 3}});

            expect(publish).toHaveBeenCalledTimes(2);
            expect(publish.mock.calls[0][0]).toEqual({
                c4_led_3_on: "ff0000",
                c4_led_3_off: "000000",
                button_3_led_mode: "push_release",
                button_3_behavior: "keypad",
                c4_verified_slot: 3,
            });
            expect(publish.mock.calls[1][0]).toEqual({c4_verified_slot: null});
        });

        it("tz still publishes the marker when every read times out", async () => {
            vi.useFakeTimers();
            try {
                const {device} = makeRespondingDevice("0x0F06", () => null);
                const publish = vi.fn();

                const promise = convertSet(undefined, "c4_verify_slot", 2, {
                    device: asDevice(device),
                    publish,
                    state: {},
                    message: {c4_verify_slot: 2},
                });
                await vi.advanceTimersByTimeAsync(10000);
                await promise;

                // An all-absent payload resolves the integration's wait as
                // "unreadable" rather than leaving it to hit its own timeout.
                expect(publish.mock.calls[0][0]).toEqual({c4_verified_slot: 2});
                expect(publish.mock.calls[1][0]).toEqual({c4_verified_slot: null});
            } finally {
                vi.runOnlyPendingTimers();
                vi.useRealTimers();
            }
        });

        it("tz rejects a non-numeric or out-of-range slot id", async () => {
            const {device} = makeRespondingDevice("0x0F07", () => null);
            const meta = {device: asDevice(device), publish: vi.fn(), state: {}, message: {}};

            await expect(convertSet(undefined, "c4_verify_slot", "abc", meta)).rejects.toThrow("expects a slot id");
            await expect(convertSet(undefined, "c4_verify_slot", 0, meta)).rejects.toThrow("expects a slot id");
            await expect(convertSet(undefined, "c4_verify_slot", 7, meta)).rejects.toThrow("expects a slot id");
        });
    });

    describe("C4-V-ROSW120", () => {
        const definition = prepareDefinition(definitions[1]);
        const tzOnOff = definition.toZigbee.find((converter) => converter.key?.includes("state"));

        function endpoint(relay: number | Error) {
            return {
                command: vi.fn(async () => undefined),
                read: vi.fn(() => (relay instanceof Error ? Promise.reject(relay) : Promise.resolve({onOff: relay}))),
            };
        }

        function turnOn(ep: ReturnType<typeof endpoint>) {
            const meta = {message: {state: "ON"}, state: {}, mapped: definition, options: {}, endpoint_name: undefined};
            // biome-ignore lint/suspicious/noExplicitAny: mock plumbing for the tz convertSet signature
            return tzOnOff?.convertSet?.(ep as any, "state", "ON", meta as any);
        }

        it("matches the device's own modelID and exposes a switch", () => {
            expect(definitions[1].zigbeeModel).toEqual(["c4:control4_light:C4-V-ROSW120"]);
            expect(definition.model).toBe("C4-V-ROSW120");
            expect(definition.exposes).toEqual(expect.arrayContaining([expect.objectContaining({type: "switch"})]));
            expect(definition.meta?.disableDefaultResponse).toBe(true);
            expect(definition.configure).toBeUndefined();
        });

        it("publishes the state read back after a command", async () => {
            const switched = endpoint(1);
            expect(await turnOn(switched)).toEqual({state: {state: "ON"}});
            expect(switched.command).toHaveBeenCalledWith("genOnOff", "on", {}, {disableDefaultResponse: true});
            expect(switched.read).toHaveBeenCalledWith("genOnOff", ["onOff"]);

            expect(await turnOn(endpoint(0))).toEqual({state: {state: "OFF"}});
        });

        it("keeps the optimistic state when the read-back fails", async () => {
            expect(await turnOn(endpoint(new Error("timeout")))).toEqual({state: {state: "ON"}});
        });

        it("doesn't poll: the button reports through the C4 text protocol", async () => {
            // onEvent only clears per-device timers on "stop"; start arms nothing.
            vi.useFakeTimers();
            try {
                const {device, ep1} = makeDevice("0x0D0F");
                await definition.onEvent?.({
                    type: "start",
                    data: {device: asDevice(device), state: {}, options: {}, deviceExposesChanged: () => {}},
                });
                await vi.advanceTimersByTimeAsync(600000);
                expect(ep1.read).not.toHaveBeenCalled();
                expect(vi.getTimerCount()).toBe(0);
            } finally {
                vi.useRealTimers();
            }
            expect(definition.options.map((option) => option.name)).not.toContain("state_poll_interval");
        });

        it("exposes the button's actions and accepts raw C4 commands", () => {
            const action = definition.exposes.find((expose) => expose.name === "action") as {values?: string[]} | undefined;
            expect(action?.values).toEqual(ACTION_VALUES.filter((value) => value.startsWith("button_1_")));
            const keys = definition.toZigbee.flatMap((converter) => converter.key ?? []);
            expect(keys).toEqual(expect.arrayContaining(["state", "c4_cmd", "c4_query"]));
        });

        it("turns a physical button press into a button_1 action", async () => {
            vi.useFakeTimers();
            try {
                // biome-ignore lint/suspicious/noExplicitAny: mock plumbing for the fz convert signature
                const handler = definition.fromZigbee.find((converter) => converter.cluster === "genPowerCfg") as any;
                const {device} = makeDevice("0x0E40", {});
                const msg = {data: Buffer.from("0t78cd sa c4.dmx.bp 00", "ascii"), endpoint: {ID: 197}, device, type: "raw", cluster: "genPowerCfg"};
                const result = await handler.convert(definition, msg, vi.fn(), {}, {state: {}, device});
                expect(result?.action).toBe("button_1_press");
                // A press never retypes the outlet or arms the keypad probe campaign.
                expect(result?.c4_device_type).toBeUndefined();
            } finally {
                resetC4HealState();
                vi.runOnlyPendingTimers();
                vi.useRealTimers();
            }
        });

        it.each(["0t1001 sa c4.dm.b0c", "0t1002 sa c4.dm.cc 00 01", "0t1003 sa c4.dm.t0c 64"])(
            "ignores the legacy dialect frame %s",
            async (frame) => {
                vi.useFakeTimers();
                try {
                    // biome-ignore lint/suspicious/noExplicitAny: mock plumbing for the fz convert signature
                    const handler = definition.fromZigbee.find((converter) => converter.cluster === "genPowerCfg") as any;
                    const {device} = makeDevice("0x0E41", {});
                    const msg = {data: Buffer.from(frame, "ascii"), endpoint: {ID: 197}, device, type: "raw", cluster: "genPowerCfg"};
                    const result = await handler.convert(definition, msg, vi.fn(), {}, {state: {}, device});
                    expect(result?.action).toBeUndefined();
                    expect(result?.brightness).toBeUndefined();
                    expect(result?.c4_device_type).toBeUndefined();
                    expect(device.meta.c4_device_type).toBeUndefined();
                    expect(result?.c4_response).toBe(frame);
                } finally {
                    resetC4HealState();
                    vi.runOnlyPendingTimers();
                    vi.useRealTimers();
                }
            },
        );

        it("never retypes the outlet on load telemetry", async () => {
            vi.useFakeTimers();
            try {
                // biome-ignore lint/suspicious/noExplicitAny: mock plumbing for the fz convert signature
                const handler = definition.fromZigbee.find((converter) => converter.cluster === "genPowerCfg") as any;
                const {device} = makeDevice("0x0E42", {});
                const msg = {
                    data: Buffer.from("0t1004 sa c4.dmx.ls 00 00 64", "ascii"),
                    endpoint: {ID: 197},
                    device,
                    type: "raw",
                    cluster: "genPowerCfg",
                };
                const result = await handler.convert(definition, msg, vi.fn(), {}, {state: {}, device});
                expect(result?.c4_device_type).toBeUndefined();
                expect(device.meta.c4_device_type).toBeUndefined();
            } finally {
                resetC4HealState();
                vi.runOnlyPendingTimers();
                vi.useRealTimers();
            }
        });
    });

    describe("Device identity (profile 0xC25D)", () => {
        // biome-ignore lint/suspicious/noExplicitAny: mock plumbing for the fz convert signature
        type AnyFn = (...args: any[]) => any;
        const definition = definitions[0];
        const fzConvert = (definition.fromZigbee as unknown as [unknown, {convert: AnyFn}])[1].convert;
        const report = {4: "5.1.1", 7: "c4:control4_light:C4-KD120"};

        function convert(
            endpointId: number,
            device: MockDevice,
            state: KeyValue = {},
            deviceExposesChanged = vi.fn(),
            data: KeyValue = report,
        ): Promise<KeyValue | undefined> {
            const msg = {data, endpoint: {ID: endpointId}, device, type: "attributeReport", cluster: "genPowerCfg"};
            return fzConvert(definition, msg, vi.fn(), {}, {state, device, deviceExposesChanged});
        }

        it("parses the model out of the c4:<class>:<model> string and the firmware", () => {
            expect(parseC4Identity(report)).toEqual({model: "C4-KD120", firmware: "5.1.1"});
            expect(parseC4Identity({7: "C4-APD120"})).toEqual({model: "C4-APD120"});
            expect(parseC4Identity({})).toEqual({});
        });

        it("publishes and stores model and firmware from an endpoint 2 report", async () => {
            const {device} = makeDevice("0x0F01");
            // A C4-KD120 also fixes the device type, published alongside (see "Typing from the reported model").
            expect(await convert(2, device)).toEqual(
                expect.objectContaining({c4_model: "C4-KD120", c4_firmware: "5.1.1", c4_device_type: "keypaddim"}),
            );
            expect(device.meta.c4_model).toBe("C4-KD120");
            expect(device.meta.c4_firmware).toBe("5.1.1");
            // Shown by Zigbee2MQTT as the model (via whiteLabel) and firmware
            expect((device as unknown as Zh.Device).modelID).toBe("C4-KD120");
            expect((device as unknown as Zh.Device).softwareBuildID).toBe("5.1.1");
            expect(device.save).toHaveBeenCalled();
        });

        it("tells Zigbee2MQTT the exposes changed only when the modelID changes", async () => {
            const {device} = makeDevice("0x0F06");
            Object.assign(device, {modelID: "C4-Zigbee"});
            const changed = vi.fn();
            await convert(2, device, {}, changed, {4: "5.1.1", 7: "c4:control4_light:C4-SW120277"});
            expect(changed).toHaveBeenCalledTimes(1);

            await convert(2, device, {c4_model: "C4-SW120277", c4_firmware: "5.1.1"}, changed, {4: "5.1.1", 7: "c4:control4_light:C4-SW120277"});
            expect(changed).toHaveBeenCalledTimes(1);
        });

        it("leaves the placeholder modelID alone for a model the definition does not list", () => {
            const {device} = makeDevice("0x0F05");
            Object.assign(device, {modelID: "C4-Zigbee"});
            applyC4Identity(asDevice(device), {model: "C4-NEW999", firmware: "6.0.0"}, {});
            expect((device as unknown as Zh.Device).modelID).toBe("C4-Zigbee");
            expect(device.meta.c4_model).toBe("C4-NEW999");
        });

        it.each(["constructor", "__proto__", "toString"])("does not treat the inherited property %s as a known model", (model) => {
            const {device} = makeDevice("0x0F06");
            Object.assign(device, {modelID: "C4-Zigbee"});
            applyC4Identity(asDevice(device), {model}, {});
            expect((device as unknown as Zh.Device).modelID).toBe("C4-Zigbee");
        });

        it("publishes nothing when the repeated report has not changed", async () => {
            const {device} = makeDevice("0x0F02", {
                c4_model: "C4-KD120",
                c4_firmware: "5.1.1",
                c4_device_type: "keypaddim",
                c4_type_confidence: C4_CONFIDENCE_CONFIRMED,
            });
            Object.assign(device, {modelID: "C4-KD120", softwareBuildID: "5.1.1"});
            expect(await convert(2, device, {c4_model: "C4-KD120", c4_firmware: "5.1.1", c4_device_type: "keypaddim"})).toBeUndefined();
            expect(device.save).not.toHaveBeenCalled();
        });

        it("ignores genPowerCfg frames from other endpoints", async () => {
            const {device} = makeDevice("0x0F03");
            expect(await convert(1, device)).toBeUndefined();
            expect(applyC4Identity(asDevice(device), {}, {})).toBeUndefined();
        });

        it("reads both attributes on endpoint 2 with the identity profile and no manufacturer code", async () => {
            const read = vi.fn(async () => report);
            const ep2 = {ID: 2, read};
            const device = {
                ieeeAddr: "0x0F04",
                meta: {},
                save: vi.fn(),
                getEndpoint: vi.fn(() => undefined),
                createEndpoint: vi.fn(() => ep2),
            };
            expect(await readC4Identity(device as unknown as Zh.Device)).toEqual({model: "C4-KD120", firmware: "5.1.1"});
            expect(device.createEndpoint).toHaveBeenCalledWith(2);
            expect(read).toHaveBeenCalledWith(1, [0x0004, 0x0007], {profileId: 0xc25d, srcEndpoint: 2, timeout: 10000});
        });
    });

    describe("Typing from the reported model", () => {
        // biome-ignore lint/suspicious/noExplicitAny: mock plumbing for the fz/tz convert signatures
        type AnyFn = (...args: any[]) => any;
        const definition = definitions[0];
        const [rawFz, identityFz] = definition.fromZigbee as unknown as [{convert: AnyFn}, {convert: AnyFn}];
        const tzDetect = (definition.toZigbee ?? []).find((tz) => tz.key?.includes("c4_detect"));

        function identityReport(device: MockDevice, model: string, state: KeyValue = {}): Promise<KeyValue | undefined> {
            const msg = {
                data: {4: "5.1.1", 7: `c4:control4_light:${model}`},
                endpoint: {ID: 2},
                device,
                type: "attributeReport",
                cluster: "genPowerCfg",
            };
            return identityFz.convert(definition, msg, vi.fn(), {}, {state, device, deviceExposesChanged: vi.fn()});
        }

        function raw(text: string, device: MockDevice, state: KeyValue = {}): Promise<KeyValue | undefined> {
            const msg = {data: Buffer.from(text, "ascii"), endpoint: {ID: 197}, device, type: "raw", cluster: "genPowerCfg"};
            return rawFz.convert(definition, msg, vi.fn(), {}, {state, device});
        }

        /**
         * A device whose EP1 answers c4.dmx.dim with `dimCode` (null = silence) and
         * every LED color query with white, through the real pending-query machinery.
         */
        function makeDimDevice(ieeeAddr: string, dimCode: string | null, meta: KeyValue = {}) {
            const zclCommand = vi.fn((cluster: number, command: unknown, payload: unknown, options: C4ZclCommandOptions): Promise<void> => {
                const data = c4WireBytes(cluster, command, payload, options);
                const match = data
                    .toString("ascii")
                    .trim()
                    .match(/^0g(\w{4}) (.+)$/);
                if (match) {
                    const [, seq, cmdBody] = match;
                    const answer = cmdBody === "c4.dmx.dim" ? (dimCode === null ? null : `000 c4.dmx.dim ${dimCode}`) : "000 c4.dmx.led ffffff";
                    if (answer !== null) queueMicrotask(() => resolveC4PendingQuery(seq, `0r${seq} ${answer}`, ieeeAddr));
                }
                return Promise.resolve();
            });
            const ep1 = {ID: 1, read: vi.fn(async () => ({})), command: vi.fn(async () => ({})), bind: vi.fn(async () => {}), zclCommand};
            const device = {
                ieeeAddr,
                meta: {...meta},
                save: vi.fn(),
                getEndpoint: vi.fn((id: number) => (id === 1 ? ep1 : undefined)),
            };
            return {device: device as MockDevice, ep1};
        }

        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            resetC4HealState();
            vi.runOnlyPendingTimers();
            vi.useRealTimers();
        });

        it.each([
            ["C4-APD120", "dimmer"],
            ["C4-FPD120", "dimmer"],
            ["C4-KD120", "keypaddim"],
            ["C4-KC120277", "keypad"],
        ])("types a %s as %s", (model, type) => {
            expect(modelDeviceType(model)).toBe(type);
            expect(C4_MODEL_TYPES[model]).toBe(type);
        });

        it.each(["C4-SW120277", "C4-V-ROSW120", "C4-NEW999", "C4-Zigbee", "constructor", "__proto__", undefined])("fixes no type for %s", (model) => {
            expect(modelDeviceType(model)).toBeUndefined();
        });

        it("takes the model from meta, then published state, then a rewritten modelID", () => {
            const {device} = makeDevice("0x1001", {c4_model: "C4-KD120"});
            expect(c4ModelType(asDevice(device))).toEqual({model: "C4-KD120", type: "keypaddim"});

            const {device: fromState} = makeDevice("0x1002");
            expect(c4ModelType(asDevice(fromState), {c4_model: "C4-APD120"})).toEqual({model: "C4-APD120", type: "dimmer"});

            const {device: fromModelID} = makeDevice("0x1003");
            Object.assign(fromModelID, {modelID: "C4-KC120277"});
            expect(c4ModelType(asDevice(fromModelID))).toEqual({model: "C4-KC120277", type: "keypad"});

            const {device: placeholder} = makeDevice("0x1004");
            Object.assign(placeholder, {modelID: "C4-Zigbee"});
            expect(c4ModelType(asDevice(placeholder))).toBeUndefined();

            // A reported model with no fixed type is not overridden by the modelID.
            const {device: relay} = makeDevice("0x1005", {c4_model: "C4-SW120277"});
            Object.assign(relay, {modelID: "C4-SW120277"});
            expect(c4ModelType(asDevice(relay))).toBeUndefined();
        });

        it("detects a C4-KD120 that answers dim code 01 as keypaddim", async () => {
            const {device} = makeDimDevice("0x1010", "01", {c4_model: "C4-KD120"});

            const detection = await detectDeviceType(asDevice(device));

            expect(detection).toEqual({deviceType: "keypaddim", dimCode: "01", confidence: C4_CONFIDENCE_CONFIRMED, model: "C4-KD120"});
        });

        it("detects a C4-APD120 that answers dim code 02 as dimmer", async () => {
            const {device} = makeDimDevice("0x1011", "02", {c4_model: "C4-APD120"});
            expect((await detectDeviceType(asDevice(device))).deviceType).toBe("dimmer");
        });

        it("detects a C4-KC120277 as a confirmed keypad even when the dim probe is silent", async () => {
            const {device} = makeDimDevice("0x1012", null, {c4_model: "C4-KC120277"});
            const pending = detectDeviceType(asDevice(device));
            await vi.advanceTimersByTimeAsync(3000);
            expect(await pending).toEqual({deviceType: "keypad", dimCode: null, confidence: C4_CONFIDENCE_CONFIRMED, model: "C4-KC120277"});
        });

        it.each([
            ["no model", {}],
            ["an unknown model", {c4_model: "C4-NEW999"}],
        ])("falls back to the dim code with %s", async (_label, meta) => {
            const {device} = makeDimDevice("0x1013", "01", meta);
            expect(await detectDeviceType(asDevice(device))).toEqual({deviceType: "dimmer", dimCode: "01", confidence: C4_CONFIDENCE_CONFIRMED});

            const {device: keypad} = makeDimDevice("0x1014", null, meta);
            const pending = detectDeviceType(asDevice(keypad));
            await vi.advanceTimersByTimeAsync(3000);
            expect(await pending).toEqual({deviceType: "keypad", dimCode: null, confidence: C4_CONFIDENCE_ASSUMED});
        });

        it("keeps typing a C4-SW120277 from its dim code (00 → keypaddim)", async () => {
            const {device} = makeDimDevice("0x1015", "00", {c4_model: "C4-SW120277"});
            expect(await detectDeviceType(asDevice(device))).toEqual({deviceType: "keypaddim", dimCode: "00", confidence: C4_CONFIDENCE_CONFIRMED});
        });

        it("c4_detect publishes the model-derived type with the real dim code", async () => {
            const {device} = makeDimDevice("0x1016", "01", {c4_model: "C4-KD120"});

            const result = await tzDetect?.convertSet?.(device as never, "c4_detect", true, {device, state: {}} as never);

            const state = (result as {state: KeyValue}).state;
            expect(state.c4_device_type).toBe("keypaddim");
            expect(state.c4_detect_result).toEqual(
                expect.objectContaining({device_type: "keypaddim", dim_code: "01", model: "C4-KD120", evidence: "reported model C4-KD120"}),
            );
            // All six slots are read for a keypad dimmer, not just the dimmer's two.
            expect(Object.keys(state).filter((key) => key.startsWith("c4_led_"))).toHaveLength(12);
            expect(device.meta.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_dim_code).toBe("01");
        });

        it("configure reads the identity first and types a fresh C4-KD120 from it", async () => {
            const {device, ep1} = makeDimDevice("0x1017", "01");
            const ep2 = {ID: 2, read: vi.fn(async () => ({4: "5.1.1", 7: "c4:control4_light:C4-KD120"}))};
            Object.assign(device, {modelID: "C4-Zigbee", createEndpoint: vi.fn(() => ep2)});

            await definition.configure?.(asDevice(device), {} as Zh.Endpoint, definition as never);

            expect(ep1.bind).toHaveBeenCalled();
            expect(device.meta.c4_model).toBe("C4-KD120");
            expect(device.meta.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
            expect(device.meta.c4_dim_code).toBe("01");
        });

        it("corrects a stored wrong type on the next identity report and publishes it", async () => {
            // The owner's "Master Main": a C4-KD120 typed dimmer from dim code 01.
            const meta = {c4_device_type: "dimmer", c4_type_confidence: C4_CONFIDENCE_CONFIRMED, c4_dim_code: "01"};
            const {device} = makeDevice("0x1020", meta);

            const result = await identityReport(device, "C4-KD120", {c4_device_type: "dimmer"});

            expect(result).toEqual(
                expect.objectContaining({
                    c4_model: "C4-KD120",
                    c4_device_type: "keypaddim",
                    c4_detect_result: expect.objectContaining({
                        device_type: "keypaddim",
                        confidence: C4_CONFIDENCE_CONFIRMED,
                        dim_code: "01",
                        model: "C4-KD120",
                        healed: true,
                        evidence: "reported model C4-KD120",
                    }),
                }),
            );
            expect(device.meta.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
            expect(device.meta.c4_dim_code).toBe("01");

            // Once corrected, the repeating report publishes nothing more.
            const state = {c4_model: "C4-KD120", c4_firmware: "5.1.1", c4_device_type: "keypaddim"};
            expect(await identityReport(device, "C4-KD120", state)).toBeUndefined();
        });

        it("republishes the type when only the published state is stale", async () => {
            const {device} = makeDevice("0x1021", {
                c4_model: "C4-KD120",
                c4_firmware: "5.1.1",
                c4_device_type: "keypaddim",
                c4_type_confidence: C4_CONFIDENCE_CONFIRMED,
            });
            Object.assign(device, {modelID: "C4-KD120", softwareBuildID: "5.1.1"});

            const result = await identityReport(device, "C4-KD120", {c4_model: "C4-KD120", c4_firmware: "5.1.1", c4_device_type: "dimmer"});

            expect(result).toEqual({c4_device_type: "keypaddim", c4_detect_result: expect.objectContaining({healed: true})});
            expect(device.save).not.toHaveBeenCalled();
        });

        it("corrects a stored wrong type at startup without probing", async () => {
            const {device} = makeDevice("0x1022", {c4_model: "C4-APD120", c4_device_type: "keypaddim", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});
            const probeFn = vi.fn(async () => null);

            c4ArmProbeOnStart(asDevice(device), {c4_device_type: "keypaddim"}, {probeFn, random: () => 0});
            await vi.advanceTimersByTimeAsync(120000);

            expect(device.meta.c4_device_type).toBe("dimmer");
            expect(probeFn).not.toHaveBeenCalled();
        });

        it("corrects a stored wrong type on the next C4 message", async () => {
            const {device} = makeDevice("0x1023", {c4_model: "C4-KD120", c4_device_type: "dimmer", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});

            const result = await raw("0t0001 sa c4.dmx.bp 00", device, {c4_device_type: "dimmer"});

            expect(result?.action).toBe("button_1_press");
            expect(result?.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_device_type).toBe("keypaddim");
        });

        it("a dim answer can't flip a model-typed device back", async () => {
            const {device} = makeDevice("0x1024", {c4_model: "C4-KD120", c4_device_type: "keypaddim", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});

            const result = await raw("0r0001 000 c4.dmx.dim 01", device, {c4_device_type: "keypaddim"});

            expect(result?.c4_device_type).toBeUndefined();
            expect(device.meta.c4_device_type).toBe("keypaddim");
            expect(device.save).not.toHaveBeenCalled();
        });

        it.each([
            ["C4-KD120", "keypaddim", {dimCode: "01"}],
            ["C4-APD120", "dimmer", {dimCode: "02"}],
            ["C4-KC120277", "keypad", {dimCode: "02"}],
            ["C4-KC120277", "keypad", {ls: true}],
            ["C4-KC120277", "keypad", {paddle: true}],
        ])("heal evidence leaves a %s at %s", (model, type, evidence) => {
            const {device} = makeDevice("0x1025", {c4_model: model, c4_device_type: type, c4_type_confidence: C4_CONFIDENCE_CONFIRMED});
            const publish = vi.fn();

            expect(applyC4Heal(asDevice(device), type, evidence, publish)).toBeNull();
            expect(device.meta.c4_device_type).toBe(type);
            expect(publish).not.toHaveBeenCalled();
        });

        it("heal evidence on a stale model-typed device restores the model's type", () => {
            const {device} = makeDevice("0x1026", {c4_model: "C4-KD120", c4_device_type: "dimmer", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});

            const state = applyC4Heal(asDevice(device), "dimmer", {dimCode: "01"}, vi.fn());

            expect(state?.c4_device_type).toBe("keypaddim");
            expect(device.meta.c4_device_type).toBe("keypaddim");
        });

        it("never probes a model-typed keypad", async () => {
            const {device} = makeDevice("0x1027", {c4_model: "C4-KC120277", c4_device_type: "keypad"});
            const probeFn = vi.fn(async () => "01");

            scheduleC4ProbeCampaign(asDevice(device), "keypad", vi.fn(), {probeFn, random: () => 0});
            await vi.advanceTimersByTimeAsync(120000);

            expect(probeFn).not.toHaveBeenCalled();
            expect(device.meta.c4_device_type).toBe("keypad");
        });

        it("a probe campaign stops and types from the model once it becomes known", async () => {
            const {device} = makeDevice("0x1028", {c4_device_type: "keypad"});
            const publish = vi.fn();
            const probeFn = vi.fn(() => {
                // The identity report lands while the probe is in flight.
                device.meta.c4_model = "C4-KD120";
                return Promise.resolve(null);
            });

            scheduleC4ProbeCampaign(asDevice(device), "keypad", publish, {probeFn, random: () => 0, backoffMs: 1000});
            await vi.advanceTimersByTimeAsync(60000);

            expect(probeFn).toHaveBeenCalledTimes(1);
            expect(device.meta.c4_device_type).toBe("keypaddim");
            expect(publish).toHaveBeenCalledWith(expect.objectContaining({c4_device_type: "keypaddim"}));
        });

        it("an unknown model keeps today's dim-code heal", async () => {
            const {device} = makeDevice("0x1029", {c4_model: "C4-NEW999", c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_ASSUMED});

            const result = await raw("0r0001 000 c4.dmx.dim 01", device, {c4_device_type: "keypad"});

            expect(result?.c4_device_type).toBe("dimmer");
            expect(device.meta.c4_device_type).toBe("dimmer");
        });

        it("a C4-FPD120 identity report rewrites the placeholder modelID and types it dimmer", async () => {
            // The owner's "Steps": a C4-FPD120 typed keypaddim from its dim code while the model was unlisted.
            const meta = {c4_device_type: "keypaddim", c4_type_confidence: C4_CONFIDENCE_CONFIRMED, c4_dim_code: "02"};
            const {device} = makeDevice("0x102c", meta);
            Object.assign(device, {modelID: "C4-Zigbee"});

            const result = await identityReport(device, "C4-FPD120", {c4_device_type: "keypaddim"});

            expect(result).toEqual(
                expect.objectContaining({
                    c4_model: "C4-FPD120",
                    c4_device_type: "dimmer",
                    c4_detect_result: expect.objectContaining({
                        device_type: "dimmer",
                        model: "C4-FPD120",
                        healed: true,
                        evidence: "reported model C4-FPD120",
                    }),
                }),
            );
            expect((device as unknown as Zh.Device).modelID).toBe("C4-FPD120");
            expect(device.meta.c4_model).toBe("C4-FPD120");
            expect(device.meta.c4_device_type).toBe("dimmer");
            expect(device.meta.c4_type_confidence).toBe(C4_CONFIDENCE_CONFIRMED);
            expect(device.save).toHaveBeenCalled();
        });

        it("corrects a stored keypaddim on a C4-FPD120 to dimmer at startup without probing", async () => {
            const {device} = makeDevice("0x102d", {c4_model: "C4-FPD120", c4_device_type: "keypaddim", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});
            Object.assign(device, {modelID: "C4-FPD120"});
            const probeFn = vi.fn(async () => null);

            c4ArmProbeOnStart(asDevice(device), {c4_device_type: "keypaddim"}, {probeFn, random: () => 0});
            await vi.advanceTimersByTimeAsync(120000);

            expect(device.meta.c4_device_type).toBe("dimmer");
            expect(probeFn).not.toHaveBeenCalled();
        });

        it("a C4-SW120277 keeps today's typing: dim-code heal, and no type from its identity report", async () => {
            const {device} = makeDevice("0x102a", {c4_model: "C4-SW120277", c4_device_type: "keypad", c4_type_confidence: C4_CONFIDENCE_ASSUMED});
            Object.assign(device, {modelID: "C4-SW120277"});

            const healed = await raw("0r0001 000 c4.dmx.dim 00", device, {c4_device_type: "keypad"});
            expect(healed?.c4_device_type).toBe("keypaddim");
            expect((healed?.c4_detect_result as KeyValue | undefined)?.dim_code).toBe("00");

            const report = await identityReport(device, "C4-SW120277", {c4_model: "C4-SW120277", c4_device_type: "keypaddim"});
            expect(report).toEqual({c4_firmware: "5.1.1"});
            expect(device.meta.c4_device_type).toBe("keypaddim");
        });

        it("the C4-V-ROSW120 outlet still never reports a type", async () => {
            const outlet = prepareDefinition(definitions[1]);
            // biome-ignore lint/suspicious/noExplicitAny: mock plumbing for the fz convert signature
            const handler = outlet.fromZigbee.find((converter) => converter.cluster === "genPowerCfg") as any;
            const {device} = makeDevice("0x102b", {c4_model: "C4-V-ROSW120"});
            Object.assign(device, {modelID: "c4:control4_light:C4-V-ROSW120"});
            const msg = {data: Buffer.from("0r0001 000 c4.dmx.dim 01", "ascii"), endpoint: {ID: 197}, device, type: "raw", cluster: "genPowerCfg"};

            const result = await handler.convert(outlet, msg, vi.fn(), {}, {state: {}, device});

            expect(result?.c4_device_type).toBeUndefined();
            expect(device.meta.c4_device_type).toBeUndefined();
            expect(applyC4ModelType(asDevice(device), {})).toBeUndefined();
        });
    });

    describe("On/off-only models", () => {
        const definition = prepareDefinition(definitions[0]);
        const exposesFor = (device: KeyValue) =>
            (definition.exposes as unknown as (d: KeyValue, o: KeyValue) => {type: string; features?: {name: string}[]}[])(device, {});
        const lightFeatures = (device: KeyValue) =>
            exposesFor(device)
                .find((expose) => expose.type === "light")
                ?.features?.map((feature) => feature.name);
        const discovery = (modelId: string): KeyValue => ({
            brightness: true,
            brightness_scale: 254,
            supported_color_modes: ["brightness"],
            device: {model_id: modelId},
        });

        it("exposes a light without brightness for a C4-SW120277", () => {
            expect(lightFeatures({modelID: "C4-SW120277"})).toEqual(["state"]);
        });

        it("keeps brightness for dimmers, unidentified devices and the docs", () => {
            for (const device of [{modelID: "C4-APD120"}, {modelID: "C4-Zigbee"}, {isDummyDevice: true}]) {
                expect(lightFeatures(device)).toEqual(["state", "brightness"]);
            }
        });

        it("turns the Home Assistant brightness slider off for a C4-SW120277", () => {
            const payload = discovery("C4-SW120277");
            definition.meta?.overrideHaDiscoveryPayload?.(payload);
            expect(payload).toEqual({brightness: false, supported_color_modes: ["onoff"], device: {model_id: "C4-SW120277"}});
        });

        it("leaves dimmer lights and other entities alone", () => {
            const dimmer = discovery("C4-APD120");
            definition.meta?.overrideHaDiscoveryPayload?.(dimmer);
            expect(dimmer).toEqual(discovery("C4-APD120"));

            const sensor: KeyValue = {device: {model_id: "C4-SW120277"}, state_class: "measurement"};
            definition.meta?.overrideHaDiscoveryPayload?.(sensor);
            expect(sensor).toEqual({device: {model_id: "C4-SW120277"}, state_class: "measurement"});
        });
    });

    describe("Frozen MQTT contract", () => {
        const definition = definitions[0];

        it("action enum carries exactly the 64 frozen values", () => {
            const expected: string[] = [];
            for (let n = 1; n <= 6; n++) {
                expected.push(
                    `button_${n}_press`,
                    `button_${n}_scene`,
                    `button_${n}_click_1`,
                    `button_${n}_click_2`,
                    `button_${n}_click_3`,
                    `button_${n}_click_4`,
                    `button_${n}_hold`,
                    `button_${n}_hold_release`,
                );
            }
            for (const paddle of ["paddle_up", "paddle_down"]) {
                expected.push(
                    `${paddle}_press`,
                    `${paddle}_scene`,
                    `${paddle}_click_1`,
                    `${paddle}_click_2`,
                    `${paddle}_click_3`,
                    `${paddle}_click_4`,
                    `${paddle}_hold`,
                    `${paddle}_hold_release`,
                );
            }
            expect([...ACTION_VALUES].sort()).toEqual(expected.sort());
        });

        it("toZigbee accepts the frozen command keys", () => {
            const keys = (definition.toZigbee ?? []).flatMap((tz) => tz.key ?? []);
            for (const frozen of ["c4_led", "c4_cmd", "c4_query", "zcl_read", "c4_probe", "c4_detect", "c4_verify_slot", "c4_read_dimming"]) {
                expect(keys).toContain(frozen);
            }
        });

        it("load telemetry publishes exactly the frozen c4_load_* keys", () => {
            const telemetry = parseLoadTelemetry("0t6850 sa c4.dmx.ls 00 00 63 0079 0070 000d 000e 03aa 0000 0000");
            expect(Object.keys(telemetry ?? {}).sort()).toEqual(
                [
                    "c4_load_voltage",
                    "c4_load_current",
                    "c4_load_power",
                    "c4_load_apparent_power",
                    "c4_load_power_factor",
                    "c4_load_field_9",
                    "c4_load_field_10",
                ].sort(),
            );
        });

        it("ambient light publishes the frozen ambient_light key", async () => {
            // The integration's ambient light sensor reads this name.
            const [rawFz] = definition.fromZigbee as unknown as [{convert: (...args: unknown[]) => Promise<KeyValue | undefined>}];
            const {device} = makeDevice("0x0F01", {c4_device_type: "dimmer", c4_type_confidence: C4_CONFIDENCE_CONFIRMED});
            const msg = {data: Buffer.from("0t0001 sa c4.dmx.amb 00 b1", "ascii"), endpoint: {ID: 197}, device, type: "raw", cluster: "genPowerCfg"};
            const result = await rawFz.convert(definition, msg, vi.fn(), {}, {state: {}, device});
            expect(result).toMatchObject({ambient_light: 0xb1});
        });

        it("dimming table reads publish exactly the frozen c4_tv_* keys", () => {
            // The integration's number entities subscribe to these names.
            expect(C4_DIMMING_PARAMS.map((param) => `c4_tv_${param}`)).toEqual([
                "c4_tv_01",
                "c4_tv_02",
                "c4_tv_03",
                "c4_tv_04",
                "c4_tv_05",
                "c4_tv_06",
                "c4_tv_08",
                "c4_tv_09",
                "c4_tv_0a",
            ]);
        });

        it("read-back reverse maps exactly invert the integration's firmware tables", () => {
            // Must mirror control4_dimmers' _BEHAVIOR_TO_FIRMWARE and
            // _LED_MODE_TO_FIRMWARE (param 01); values hardware-confirmed in
            // issue #145. A drift here makes verify lie in both directions.
            expect(BEHAVIOR_FROM_FIRMWARE).toEqual({
                "00": "load_on",
                "01": "load_off",
                "02": "toggle_load",
                "03": "keypad",
            });
            expect(LED_MODE_FROM_FIRMWARE).toEqual({
                "00": "programmed",
                "01": "follow_load",
                "02": "push_release",
            });
        });

        it("exposes no effect or power-on behavior select", () => {
            const exposes = prepareDefinition(definition).exposes as unknown as (d: KeyValue, o: KeyValue) => {name?: string}[];
            for (const modelID of ["C4-APD120", "C4-SW120277"]) {
                const names = exposes({modelID}, {}).map((expose) => expose.name);
                expect(names).not.toContain("effect");
                expect(names).not.toContain("power_on_behavior");
            }
        });

        it("definition model and vendor are stable", () => {
            expect(definition.model).toBe("C4-Zigbee");
            expect(definition.vendor).toBe("Control4");
        });

        it("whiteLabels every identity model and lists it as a zigbeeModel", () => {
            const models = ["C4-APD120", "C4-FPD120", "C4-KD120", "C4-KC120277", "C4-SW120277"];
            expect((definition.whiteLabel ?? []).map((w) => w.model)).toEqual(models);
            for (const model of models) {
                expect(definition.zigbeeModel).toContain(model);
            }
        });

        it("fingerprint matches on the Control4 manufacturer ID", () => {
            expect(definition.fingerprint).toEqual([{manufacturerID: 43981}]);
        });
    });
});
