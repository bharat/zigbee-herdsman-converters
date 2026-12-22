/**
 * Control4 in-wall Zigbee devices (C4-APD120 dimmer, C4-KD120 keypad dimmer,
 * C4-KC120277 configurable keypad) carry LED control, button events and
 * device identification over a proprietary ASCII protocol on custom Zigbee
 * profile 0xC25C ("MIB"):
 *
 *   Command:   "0s<seq_hex> <command> <params>\r\n"
 *   Query:     "0g<seq_hex> <command> <params>\r\n"
 *   Response:  "0r<seq_hex> 000 [data]\r\n"  (000 = success)
 *   Telemetry: "0t<seq_hex> sa <command> <data>\r\n"
 *
 * Commands go to device endpoint 1; responses and telemetry arrive from
 * endpoint 197 (0xC5). Standard on/off and dimming use genOnOff /
 * genLevelCtrl on endpoint 1 (profile 0x0104).
 */

import {logger} from "./logger";
import type {KeyValue, Publish, Zh} from "./types";

const NS = "zhc:control4";

/** C4 "MIB" profile for text commands (49756) */
export const C4_MIB_PROFILE = 0xc25c;
/** Proprietary cluster carrying C4 text frames (NOT genPowerCfg, same ID) */
export const C4_CLUSTER = 1;

/** C4 identity profile (49757): devices report, and answer reads for, their model and firmware */
export const C4_IDENTITY_PROFILE = 0xc25d;
/** Endpoint the identity attributes live on (absent from the simple descriptors) */
export const C4_IDENTITY_ENDPOINT = 2;
/** Identity attributes on C4_CLUSTER: firmware version and a "c4:<class>:<model>" string */
export const C4_ATTR_FIRMWARE = 0x0004;
export const C4_ATTR_MODEL = 0x0007;

/**
 * Models the reported identity may name, and how they are shown. The
 * reported model replaces the "C4-Zigbee" placeholder modelID (genBasic is
 * unreadable on these devices), which lets the definition's whiteLabel show
 * the real model; models not listed here leave the modelID alone so the
 * definition still matches.
 */
export const C4_IDENTITY_MODELS: Record<string, string> = {
    "C4-APD120": "Adaptive phase dimmer",
    "C4-FPD120": "Forward phase dimmer",
    "C4-KD120": "Keypad dimmer",
    "C4-KC120277": "Configurable keypad",
    "C4-SW120277": "Switch",
};

/** Reported models that switch their load on and off and can't dim it */
export const C4_ONOFF_MODELS = ["C4-SW120277"];

export interface C4Identity {
    model?: string;
    firmware?: string;
}

/** Shape an unlisted reported model must have to be stored or published. */
const C4_MODEL_NAME = /^[A-Za-z0-9-]{1,32}$/;

/** Shape a reported firmware version must have: printable ASCII, at most 32 characters. */
const C4_FIRMWARE_VERSION = /^[\x20-\x7e]{1,32}$/;

/** True for a model name that may be stored: a listed model, or a short plain name. */
export function isAcceptableC4Model(model: string): boolean {
    return Object.hasOwn(C4_IDENTITY_MODELS, model) || C4_MODEL_NAME.test(model);
}

/**
 * Extract model and firmware from an identity report or read response (keyed
 * by raw attribute ID). A model that is neither listed nor a short plain name,
 * or a firmware string with control characters, is dropped.
 */
export function parseC4Identity(data: KeyValue): C4Identity {
    const identity: C4Identity = {};
    const model = data[C4_ATTR_MODEL];
    if (typeof model === "string") {
        // "c4:control4_light:C4-APD120" -> "C4-APD120"
        const name = /^c4:[^:]*:(.+)$/.exec(model)?.[1] ?? model;
        if (isAcceptableC4Model(name)) identity.model = name;
        else logger.debug(`Ignoring malformed reported model ${JSON.stringify(model.slice(0, 64))}`, NS);
    }
    const firmware = data[C4_ATTR_FIRMWARE];
    if (typeof firmware === "string") {
        if (C4_FIRMWARE_VERSION.test(firmware)) identity.firmware = firmware;
        else logger.debug(`Ignoring malformed reported firmware ${JSON.stringify(firmware.slice(0, 64))}`, NS);
    }
    return identity;
}

/**
 * Minimum time between two persisted identity changes (firmware, or an
 * unlisted model) or two dim-answer type heals for one device. Each persist
 * rewrites the whole herdsman database, so a device flipping its reports
 * must not be able to force a write per frame.
 */
export const C4_PERSIST_MIN_INTERVAL_MS = 10 * 60 * 1000;

const c4LastIdentityPersist = new Map<string, number>();
const c4LastDimHealPersist = new Map<string, number>();

/** True when `ieeeAddr` hasn't persisted through `map` within C4_PERSIST_MIN_INTERVAL_MS. */
function c4PersistDue(map: Map<string, number>, ieeeAddr: string): boolean {
    const last = map.get(ieeeAddr);
    return last === undefined || Date.now() - last >= C4_PERSIST_MIN_INTERVAL_MS;
}

/** Most entries any once-per-key log guard keeps, so hostile input can't grow it without bound. */
const C4_LOG_GUARD_MAX = 256;

/** Record `key` in a bounded once-only log guard; true the first time it is seen. */
function c4FirstTime(guard: Set<string | number>, key: string | number): boolean {
    if (guard.has(key)) return false;
    if (guard.size >= C4_LOG_GUARD_MAX) guard.clear();
    guard.add(key);
    return true;
}

const loggedModelConflicts = new Set<string | number>();

/** The listed model already stored for a device, which later reports can't replace. */
function lockedC4Model(device: Zh.Device): string | undefined {
    const model = device.meta.c4_model;
    return typeof model === "string" && Object.hasOwn(C4_IDENTITY_MODELS, model) ? model : undefined;
}

/**
 * Store a parsed identity on the device (meta, plus modelID and
 * softwareBuildID, which Zigbee2MQTT shows as the model and firmware) and
 * return the c4_model /
 * c4_firmware state that changed, or undefined when nothing did (the
 * identity report repeats about once a minute).
 *
 * Once a listed model is stored it is kept: a different model reported
 * later is ignored (logged once per device). Other identity changes are
 * persisted at most once per C4_PERSIST_MIN_INTERVAL_MS per device; the
 * first value, and a first listed model, are always taken.
 */
export function applyC4Identity(device: Zh.Device | undefined, identity: C4Identity, state: KeyValue | undefined): KeyValue | undefined {
    let model = identity.model;
    let firmware = identity.firmware;

    if (device) {
        const ieeeAddr = device.ieeeAddr;
        const locked = lockedC4Model(device);
        if (model && locked && model !== locked) {
            if (c4FirstTime(loggedModelConflicts, ieeeAddr)) {
                logger.warning(`${ieeeAddr}: ignoring reported model ${JSON.stringify(model)}, already identified as ${locked}`, NS);
            }
            model = undefined;
        }

        const modelChanges = model !== undefined && device.meta.c4_model !== model;
        const firmwareChanges = firmware !== undefined && (device.meta.c4_firmware !== firmware || device.softwareBuildID !== firmware);
        // The first model, and the first listed one, are taken at once; so is the first firmware.
        const modelFree = model !== undefined && (device.meta.c4_model === undefined || (!locked && Object.hasOwn(C4_IDENTITY_MODELS, model)));
        const firmwareFree = device.meta.c4_firmware === undefined;
        const due = c4PersistDue(c4LastIdentityPersist, ieeeAddr);
        if (modelChanges && !modelFree && !due) {
            logger.debug(`${ieeeAddr}: model change to ${JSON.stringify(model)} deferred (rate limited)`, NS);
            model = undefined;
        }
        if (firmwareChanges && !firmwareFree && !due) {
            logger.debug(`${ieeeAddr}: firmware change to ${JSON.stringify(firmware)} deferred (rate limited)`, NS);
            firmware = undefined;
        }

        let dirty = false;
        if (model && device.meta.c4_model !== model) {
            device.meta.c4_model = model;
            dirty = true;
        }
        if (model && Object.hasOwn(C4_IDENTITY_MODELS, model) && device.modelID !== model) {
            device.modelID = model;
            dirty = true;
        }
        if (firmware && (device.meta.c4_firmware !== firmware || device.softwareBuildID !== firmware)) {
            device.meta.c4_firmware = firmware;
            device.softwareBuildID = firmware;
            dirty = true;
        }
        if (dirty) {
            saveC4Device(device);
            c4LastIdentityPersist.set(ieeeAddr, Date.now());
        }
    }

    const changed: KeyValue = {};
    if (model && state?.c4_model !== model) changed.c4_model = model;
    if (firmware && state?.c4_firmware !== firmware) changed.c4_firmware = firmware;
    return Object.keys(changed).length > 0 ? changed : undefined;
}

/**
 * Read model and firmware on demand. A plain global read: with a
 * manufacturer code the device rejects it (default response 0x84).
 */
export async function readC4Identity(device: Zh.Device): Promise<C4Identity> {
    const endpoint = device.getEndpoint(C4_IDENTITY_ENDPOINT) ?? device.createEndpoint(C4_IDENTITY_ENDPOINT);
    const result = await endpoint.read(C4_CLUSTER, [C4_ATTR_FIRMWARE, C4_ATTR_MODEL], {
        profileId: C4_IDENTITY_PROFILE,
        srcEndpoint: C4_IDENTITY_ENDPOINT,
        timeout: 10000,
    });
    return parseC4Identity(result as KeyValue);
}

// All newer C4 devices have a 6-slot chassis with hex button ids 00-05;
// the APD120 dimmer uses only 01 (top rocker) and 04 (bottom rocker).

export interface C4Button {
    idx: number;
    id: string;
}

export const BUTTONS: readonly C4Button[] = [
    {idx: 1, id: "00"},
    {idx: 2, id: "01"},
    {idx: 3, id: "02"},
    {idx: 4, id: "03"},
    {idx: 5, id: "04"},
    {idx: 6, id: "05"},
];

/** Legacy name map for the raw c4_led interface */
export const LED_IDS: Record<string, string> = {top: "01", bottom: "04"};
for (const b of BUTTONS) {
    LED_IDS[String(b.idx)] = b.id;
}

export const LED_MODES: Record<string, string> = {
    on: "03", // Color shown when the dimmer load is ON
    off: "04", // Color shown when the dimmer load is OFF
};

// Load-bearing devices expose the physical paddle halves on wire ids
// 0x07/0x08, a separate id space from the six button-array slots (00-05);
// they surface as paddle_up / paddle_down actions rather than button_N.
export const PADDLE_WIRE_IDS: Record<number, string> = {
    7: "paddle_up",
    8: "paddle_down",
};

export const PADDLE_TARGETS: readonly string[] = ["paddle_up", "paddle_down"];

function actionVariants(prefix: string): string[] {
    return [
        `${prefix}_press`,
        `${prefix}_scene`,
        `${prefix}_click_1`,
        `${prefix}_click_2`,
        `${prefix}_click_3`,
        `${prefix}_click_4`,
        `${prefix}_hold`,
        `${prefix}_hold_release`,
    ];
}

/** Action values for button and paddle events (the frozen MQTT enum contract). */
export const ACTION_VALUES: readonly string[] = [
    ...BUTTONS.flatMap((btn) => actionVariants(`button_${btn.idx}`)),
    ...PADDLE_TARGETS.flatMap(actionVariants),
];

// C4 LEDs respond non-linearly (low channel values wash out saturated
// colors) and only ever show pure colors; gamma 2.0 compresses low values,
// e.g. HSV(241°, 92%, 100%) → 0000ff instead of 1814ff.
export const C4_LED_GAMMA = 2.0;

/** Apply gamma to a 0-1 channel value, return 0-255 integer */
export function applyGamma(value01: number): number {
    return Math.round(255 * Math.max(0, Math.min(1, value01)) ** C4_LED_GAMMA);
}

/** HSV → RGB hex. h: 0-360, s: 0-100, v: 0-1 */
export function hsvToRgbHex(h: number, s: number, v = 1): string {
    s /= 100;
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let rgb: [number, number, number];
    if (h < 60) rgb = [c, x, 0];
    else if (h < 120) rgb = [x, c, 0];
    else if (h < 180) rgb = [0, c, x];
    else if (h < 240) rgb = [0, x, c];
    else if (h < 300) rgb = [x, 0, c];
    else rgb = [c, 0, x];
    return rgb
        .map((ch) =>
            applyGamma(ch + m)
                .toString(16)
                .padStart(2, "0"),
        )
        .join("");
}

/** CIE 1931 XY → sRGB hex (D65 illuminant), assuming Y brightness = 1 */
export function xyToRgbHex(x: number, y: number): string {
    if (y === 0) return "000000";
    const yy = 1;
    const xx = (yy / y) * x;
    const zz = (yy / y) * (1 - x - y);
    const r = xx * 3.2406 + yy * -1.5372 + zz * -0.4986;
    const g = xx * -0.9689 + yy * 1.8758 + zz * 0.0415;
    const b = xx * 0.0557 + yy * -0.204 + zz * 1.057;
    return [r, g, b].map((ch) => applyGamma(ch).toString(16).padStart(2, "0")).join("");
}

export function rgbHexToHs(hex: string): {hue: number; saturation: number} {
    const r = Number.parseInt(hex.substring(0, 2), 16) / 255;
    const g = Number.parseInt(hex.substring(2, 4), 16) / 255;
    const b = Number.parseInt(hex.substring(4, 6), 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h = Math.round(h * 60);
        if (h < 0) h += 360;
    }
    const s = max === 0 ? 0 : Math.round((d / max) * 100);
    return {hue: h, saturation: s};
}

let seqCounter = Math.floor(Math.random() * 0xffff);

export function nextSeq(): string {
    seqCounter = (seqCounter + 1) & 0xffff;
    return seqCounter.toString(16).padStart(4, "0");
}

/** Reset counter to a known value (for testing) */
export function resetSeqCounter(value = 0): void {
    seqCounter = value & 0xffff;
}

/** Get current counter value (for testing) */
export function getSeqCounter(): number {
    return seqCounter;
}

export function formatSetCommand(seq: string, cmdBody: string): string {
    return `0s${seq} ${cmdBody}\r\n`;
}

export function formatGetCommand(seq: string, cmdBody: string): string {
    return `0g${seq} ${cmdBody}\r\n`;
}

// Reply parsers match the whole reply frame, "0r<seq> 000 <command> <data>",
// so a command name or status appearing inside some other frame (telemetry,
// or a reply to a different command) is never read as an answer.

/** Parse LED color from response: "0r<seq> 000 c4.dmx.led <RRGGBB>" → hex string or null */
export function parseLedColorResponse(responseText?: string | null): string | null {
    if (!responseText) return null;
    const match = responseText.match(/^0r[0-9a-fA-F]{4}\s+000 c4\.dmx\.led ([0-9a-fA-F]{6})\s*$/);
    return match ? match[1].toLowerCase() : null;
}

/** Parse dimmer type from response: "0r<seq> 000 c4.dmx.dim <XX>" → two-hex-digit type code or null */
export function parseDimResponse(responseText?: string | null): string | null {
    if (!responseText) return null;
    const match = responseText.match(/^0r[0-9a-fA-F]{4}\s+000 c4\.dmx\.dim ([0-9a-fA-F]{2})\s*$/);
    return match ? match[1].toLowerCase() : null;
}

export function parseResponseSeq(text: string): string | null {
    const match = text.match(/^0r([0-9a-fA-F]{4})\s/);
    return match ? match[1] : null;
}

// Ambient light: each switch reads one byte, 0x00-0xff, from a light sensor
// on its face. It isn't lux; the value saturates at ff and isn't linear.
// "c4.dmx.amb 00" reads it. With "c4.dmx.amb 01 02" the switch also pushes it
// on change, at most once per "c4.dmx.amb 04" milliseconds (5000 by default).

/**
 * Parse an ambient light push, "0t<seq> sa c4.dmx.amb <live> <reported>", into
 * the reported (second) byte: the value an "amb 00" read returns. The first
 * byte is the live reading at send time and comes out 00 on the push sent
 * when push mode is turned on, so it isn't used.
 */
export function parseAmbientPush(text?: string | null): number | null {
    if (!text) return null;
    const match = text.match(/^0t[0-9a-fA-F]{4}\s+sa c4\.dmx\.amb [0-9a-fA-F]{2} ([0-9a-fA-F]{2})\s*$/);
    return match ? Number.parseInt(match[1], 16) : null;
}

/**
 * Parse a "c4.dmx.amb 00" reply, "0r<seq> 000 c4.dmx.amb <reading>". Replies to
 * the other amb parameters have the same shape (01 answers "00", 03 "1e",
 * 05 "ff"), so only call this for a reply to a read we sent: see
 * takeC4AmbientRead.
 */
export function parseAmbientReadReply(text?: string | null): number | null {
    if (!text) return null;
    const match = text.match(/^0r[0-9a-fA-F]{4}\s+000 c4\.dmx\.amb ([0-9a-fA-F]{2})\s*$/);
    return match ? Number.parseInt(match[1], 16) : null;
}

/** True when a query body is the ambient light read, "c4.dmx.amb 00". */
export function isC4AmbientRead(cmdBody: string): boolean {
    return /^c4\.dmx\.amb\s+00$/.test(cmdBody.trim());
}

/** How long an ambient light read waits for its reply before it is forgotten. */
export const C4_AMBIENT_READ_TTL_MS = 10 * 1000;

/** Most ambient light reads tracked at once; the oldest is dropped beyond this. */
const C4_AMBIENT_READ_MAX = 256;

// Ambient light reads sent and not answered yet, keyed by device and sequence
// number, with the time each one expires.
const c4AmbientReads = new Map<string, number>();

/** Remember that `seq` reads the ambient light of `ieeeAddr`. */
export function noteC4AmbientRead(ieeeAddr: string, seq: string): void {
    const now = Date.now();
    for (const [key, expires] of c4AmbientReads) {
        if (expires <= now) c4AmbientReads.delete(key);
    }
    while (c4AmbientReads.size >= C4_AMBIENT_READ_MAX) {
        const oldest = c4AmbientReads.keys().next().value;
        if (oldest === undefined) break;
        c4AmbientReads.delete(oldest);
    }
    c4AmbientReads.set(pendingQueryKey(ieeeAddr, seq), now + C4_AMBIENT_READ_TTL_MS);
}

/** True, once, when `seq` is an unexpired ambient light read of `ieeeAddr`. */
export function takeC4AmbientRead(ieeeAddr: string | undefined, seq: string): boolean {
    if (!ieeeAddr) return false;
    const key = pendingQueryKey(ieeeAddr, seq);
    const expires = c4AmbientReads.get(key);
    if (expires === undefined) return false;
    c4AmbientReads.delete(key);
    return expires > Date.now();
}

function forgetC4AmbientReads(ieeeAddr: string): void {
    for (const key of [...c4AmbientReads.keys()]) {
        if (key.startsWith(`${ieeeAddr}/`)) c4AmbientReads.delete(key);
    }
}

// Bounded through c4FirstTime; every malformed id shares one key.
const loggedUnknownWireIds = new Set<string | number>();

/** Reset the once-per-wire-id unknown-id log guard (for testing). */
export function resetC4ButtonLogState(): void {
    loggedUnknownWireIds.clear();
}

export interface C4ButtonTarget {
    prefix: string;
    buttonId?: number;
    paddle?: string;
}

export interface C4ButtonEvent {
    action: string;
    type: "press" | "click" | "scene" | "hold" | "hold_release";
    buttonId?: number;
    paddle?: string;
    clickCount?: number;
}

/** A wire id as the dmx frames carry it: exactly two hex digits. */
const C4_WIRE_ID = /^[0-9a-fA-F]{2}$/;

/**
 * Map a bp/cc/sc/hc/he wire id: 0x00-0x05 → button_1..6, 0x07/0x08 → paddle halves.
 * Anything else (another value, or not two hex digits) maps to nothing, so
 * no action outside ACTION_VALUES is ever published; it is logged once.
 */
export function resolveButtonTarget(wireIdHex: string): C4ButtonTarget | null {
    const wireId = C4_WIRE_ID.test(wireIdHex) ? Number.parseInt(wireIdHex, 16) : Number.NaN;

    const paddle = Object.hasOwn(PADDLE_WIRE_IDS, wireId) ? PADDLE_WIRE_IDS[wireId] : undefined;
    if (paddle) return {prefix: paddle, paddle};

    if (wireId >= 0x00 && wireId <= 0x05) return {prefix: `button_${wireId + 1}`, buttonId: wireId + 1};

    const known = !Number.isNaN(wireId);
    if (c4FirstTime(loggedUnknownWireIds, known ? wireId : "malformed")) {
        const shown = known ? `0x${wireIdHex.toLowerCase()}` : "(malformed)";
        logger.warning(`Unknown wire id ${shown}: not a button slot (0x00-0x05) or paddle half (0x07/0x08), ignored`, NS);
    }
    return null;
}

/** A click count: one or two hex digits, else null. */
function parseClickCount(countHex: string): number | null {
    return /^[0-9a-fA-F]{1,2}$/.test(countHex) ? Number.parseInt(countHex, 16) : null;
}

function targetIdentity(target: C4ButtonTarget): {paddle: string} | {buttonId: number | undefined} {
    return target.paddle ? {paddle: target.paddle} : {buttonId: target.buttonId};
}

/**
 * Legacy (pre-dmx) dimmers such as the C4-DIM1-Z speak the older "c4.dm."
 * dialect, where paddle halves are wire ids 0 (top) and 1 (bottom) rather
 * than the dmx paddle ids 0x07/0x08.
 */
export const LEGACY_DM_PADDLE_IDS: Record<number, string> = {
    0: "paddle_up",
    1: "paddle_down",
};

function resolveLegacyDmTarget(wireIdHex: string): C4ButtonTarget | null {
    if (!/^[0-9a-fA-F]{1,2}$/.test(wireIdHex)) return null;
    const wireId = Number.parseInt(wireIdHex, 16);
    const paddle = Object.hasOwn(LEGACY_DM_PADDLE_IDS, wireId) ? LEGACY_DM_PADDLE_IDS[wireId] : undefined;
    return paddle ? {prefix: paddle, paddle} : null;
}

function parseLegacyDmButtonEvent(text: string): C4ButtonEvent | null {
    // Legacy paddle press: 0t<seq> sa c4.dm.b<id><phase>. Observed phases:
    // "c" on a tap (followed later by cc), "b" when a hold-to-dim begins and
    // "e" when it ends. Tap and hold-begin both map to <paddle>_press, matching
    // the dmx bp-at-press-start semantics; hold-end is left unmapped so the
    // frozen ACTION_VALUES enum is unchanged (it still surfaces as c4_response).
    const pressMatch = text.match(/^0t\w+ sa c4\.dm\.b([0-9a-fA-F])[cb]\b/);
    if (pressMatch) {
        const target = resolveLegacyDmTarget(pressMatch[1]);
        if (!target) return null;
        return {action: `${target.prefix}_press`, ...targetIdentity(target), type: "press"};
    }

    // Legacy click count: 0t<seq> sa c4.dm.cc <id> <count>
    const ccMatch = text.match(/^0t\w+ sa c4\.dm\.cc (\w+) (\w+)/);
    if (ccMatch) {
        const target = resolveLegacyDmTarget(ccMatch[1]);
        if (!target) return null;
        const count = parseClickCount(ccMatch[2]);
        if (count === null) return null;
        const clicks = clampClickCount(count);
        return {action: `${target.prefix}_click_${clicks}`, ...targetIdentity(target), clickCount: clicks, type: "click"};
    }

    return null;
}

// Firmware counts every tap of a burst, but the frozen action enum only goes up
// to click_4, so anything past that reports as the highest declared count.
function clampClickCount(count: number): number {
    return Math.min(Math.max(count, 1), 4);
}

export function parseButtonEvent(text: string): C4ButtonEvent | null {
    const legacy = parseLegacyDmButtonEvent(text);
    if (legacy) return legacy;

    // Button press: 0t<seq> sa c4.dmx.bp <btn>
    const bpMatch = text.match(/^0t\w+ sa c4\.dmx\.bp (\w+)/);
    if (bpMatch) {
        const target = resolveButtonTarget(bpMatch[1]);
        if (!target) return null;
        return {action: `${target.prefix}_press`, ...targetIdentity(target), type: "press"};
    }

    // Click count: 0t<seq> sa c4.dmx.cc <btn> <count>
    const ccMatch = text.match(/^0t\w+ sa c4\.dmx\.cc (\w+) (\w+)/);
    if (ccMatch) {
        const target = resolveButtonTarget(ccMatch[1]);
        if (!target) return null;
        const count = parseClickCount(ccMatch[2]);
        if (count === null) return null;
        const clicks = clampClickCount(count);
        return {action: `${target.prefix}_click_${clicks}`, ...targetIdentity(target), clickCount: clicks, type: "click"};
    }

    // Scene change: 0t<seq> sa c4.dmx.sc <btn>
    const scMatch = text.match(/^0t\w+ sa c4\.dmx\.sc (\w+)/);
    if (scMatch) {
        const target = resolveButtonTarget(scMatch[1]);
        if (!target) return null;
        return {action: `${target.prefix}_scene`, ...targetIdentity(target), type: "scene"};
    }

    // Hold: a press held past ~400 ms sends 0t<seq> sa c4.dmx.hc <btn>, then
    // repeats it about once a second while held; release sends c4.dmx.he <btn>.
    // A short press sends sc (scene) on release instead, never hc.
    const holdMatch = text.match(/^0t\w+ sa c4\.dmx\.h([ce]) (\w+)/);
    if (holdMatch) {
        const target = resolveButtonTarget(holdMatch[2]);
        if (!target) return null;
        if (holdMatch[1] === "c") {
            return {action: `${target.prefix}_hold`, ...targetIdentity(target), type: "hold"};
        }
        return {action: `${target.prefix}_hold_release`, ...targetIdentity(target), type: "hold_release"};
    }

    return null;
}

/** Longest device text a log line quotes before truncating it. */
const C4_LOG_TEXT_MAX = 200;

/**
 * Quote device-supplied text for a log line. JSON string escaping turns CR,
 * LF, ESC and the other control characters into visible escapes, so a frame
 * can't forge log lines or drive a terminal; anything else outside printable
 * ASCII (DEL, C1 controls, Unicode line separators) is escaped as well.
 */
export function c4LogText(text: string): string {
    const clipped = text.length > C4_LOG_TEXT_MAX ? `${text.slice(0, C4_LOG_TEXT_MAX)}...` : text;
    return JSON.stringify(clipped).replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Minimum time between two malformed-frame warnings for one device. */
export const C4_FRAME_WARN_INTERVAL_MS = 60 * 1000;

const c4LastFrameWarning = new Map<string, number>();

/** Warn about a device's frame at most once per C4_FRAME_WARN_INTERVAL_MS per device; debug otherwise. */
function warnC4Frame(ieeeAddr: string | undefined, message: string): void {
    const key = ieeeAddr ?? "?";
    const now = Date.now();
    const last = c4LastFrameWarning.get(key);
    if (last !== undefined && now - last < C4_FRAME_WARN_INTERVAL_MS) {
        logger.debug(message, NS);
        return;
    }
    c4LastFrameWarning.set(key, now);
    logger.warning(message, NS);
}

/** One ls data field: one to four hex digits. */
const C4_TELEMETRY_FIELD = /^[0-9a-fA-F]{1,4}$/;

/** Parse load telemetry as a hex percent (0x00-0x64): dmx "c4.dmx.ls" (third data field) or legacy "c4.dm.t0c <level>". */
export function parseLoadStatus(text: string, ieeeAddr?: string): {level: number} | null {
    // dmx telemetry: the third data field is the level. Legacy "c4.dm." dimmers
    // (C4-DIM1-Z) instead report each ramp step as "c4.dm.t0c <level>".
    const match = text.match(/^0t\w+ sa c4\.dmx\.ls \w+ \w+ (\w+)/) ?? text.match(/^0t\w+ sa c4\.dm\.t0c (\w+)/);
    if (!match) return null;

    const level = C4_TELEMETRY_FIELD.test(match[1]) ? Number.parseInt(match[1], 16) : Number.NaN;
    if (Number.isNaN(level) || level > 0x64) {
        warnC4Frame(ieeeAddr, `${ieeeAddr ?? "?"}: ignoring out-of-range load level: ${c4LogText(text)}`);
        return null;
    }

    return {level};
}

/** Number of data fields in a full ls frame; shorter frames carry no electrical readings. */
const C4_LS_TELEMETRY_FIELDS = 10;

/** Most data fields an ls frame may carry before it is treated as malformed. */
const C4_LS_TELEMETRY_MAX_FIELDS = 16;

/**
 * Inclusive plausibility range of each electrical reading, generous for a
 * 120-277 V in-wall load. A reading outside its range drops the whole set
 * rather than letting a garbage value reach long-term statistics.
 */
export const C4_TELEMETRY_RANGES = {
    voltage: [0, 600],
    currentMa: [0, 20000],
    power: [0, 5000],
    apparentPower: [0, 5000],
    powerFactor: [0, 1000],
} as const;

/**
 * Parse the electrical readings from a full ls frame, for example
 * "0t6850 sa c4.dmx.ls 00 00 63 0079 0070 000d 000e 03aa 0000 0000".
 * After the level: volts, milliamps, watts, volt-amps, power factor x1000, and
 * two fields of unknown meaning, published raw. The names are inferred from
 * captured frames (V x mA = VA, VA x PF = W), not from documentation.
 * Every field must be 1-4 hex digits and every named reading within
 * C4_TELEMETRY_RANGES, else the readings are dropped (null).
 */
export function parseLoadTelemetry(text: string): KeyValue | null {
    const match = text.match(/^0t\w+ sa c4\.dmx\.ls\s+(.+)$/);
    if (!match) return null;

    const fields = match[1].trim().split(/\s+/);
    if (fields.length < C4_LS_TELEMETRY_FIELDS || fields.length > C4_LS_TELEMETRY_MAX_FIELDS) return null;
    if (!fields.every((field) => C4_TELEMETRY_FIELD.test(field))) return null;

    const [voltage, currentMa, power, apparentPower, powerFactor, unknown9, unknown10] = fields.slice(3).map((field) => Number.parseInt(field, 16));
    const readings = {voltage, currentMa, power, apparentPower, powerFactor};
    for (const [name, [min, max]] of Object.entries(C4_TELEMETRY_RANGES)) {
        const value = readings[name as keyof typeof readings];
        if (value < min || value > max) {
            logger.debug(`Dropping implausible load telemetry (${name} ${value}): ${c4LogText(text)}`, NS);
            return null;
        }
    }
    return {
        c4_load_voltage: voltage,
        c4_load_current: currentMa,
        c4_load_power: power,
        c4_load_apparent_power: apparentPower,
        c4_load_power_factor: powerFactor / 1000,
        c4_load_field_9: unknown9,
        c4_load_field_10: unknown10,
    };
}

/** Dimming table parameters readable with "c4.dm.tv 00 <param>". */
export const C4_DIMMING_PARAMS = ["01", "02", "03", "04", "05", "06", "08", "09", "0a"];

/** Parse a dimming table reply, "0r<seq> 000 c4.dm.tv 02ee" → 750, or null. */
export function parseDimmingResponse(responseText?: string | null): number | null {
    if (!responseText) return null;
    const match = responseText.match(/^0r[0-9a-fA-F]{4}\s+000 c4\.dm\.tv ([0-9a-fA-F]{1,8})\s*$/);
    return match ? Number.parseInt(match[1], 16) : null;
}

/**
 * Read the dimming table as c4_tv_<param> state keys. A parameter is absent
 * when its read timed out or the device rejected it. Replies don't echo the
 * parameter, so the query's sequence number is what ties a reply to it.
 */
export async function readDimmingTable(device: Zh.Device): Promise<KeyValue> {
    const state: KeyValue = {};
    for (const param of C4_DIMMING_PARAMS) {
        Object.assign(state, await readDimmingParam(device, param));
    }
    return state;
}

/** Read one dimming table parameter as its c4_tv_<param> state key; empty when there's no valid reply. */
export async function readDimmingParam(device: Zh.Device, param: string): Promise<KeyValue> {
    const value = parseDimmingResponse(await queryC4WithResponse(device, `c4.dm.tv 00 ${param}`, 2000));
    return value === null ? {} : {[`c4_tv_${param}`]: value};
}

/**
 * The parameter a raw command writes in the dimming table, "c4.dm.tv 00 02 000001f4" → "02", or null.
 * Only C4_DIMMING_PARAMS count, so a read-back never publishes a c4_tv_* key outside the contract.
 */
export function parseDimmingWriteParam(command: string): string | null {
    const match = command.match(/^c4\.dm\.tv 00 ([0-9a-fA-F]{2}) [0-9a-fA-F]+$/);
    if (!match) return null;
    const param = match[1].toLowerCase();
    return C4_DIMMING_PARAMS.includes(param) ? param : null;
}

export type C4DeviceType = "dimmer" | "keypaddim" | "keypad";

/**
 * Fallback typing from the c4.dmx.dim answer, used only while the model is
 * unknown. The code reflects the load's configured phase rather than the
 * hardware, so it guesses wrong in practice: a C4-KD120 set to forward phase
 * answers 01 and an APD120 set to reverse phase answers 02.
 */
export const DIM_TYPE_MAP: Record<string, C4DeviceType> = {
    "01": "dimmer", // forward phase, usually a C4-APD120 (2 buttons)
    "02": "keypaddim", // reverse phase, usually a C4-KD120 (6 buttons + load)
};

/**
 * Device type fixed by the model the device reports (see readC4Identity).
 * A listed model wins over the dim code and over self-heal evidence. Models
 * not listed, such as the C4-SW120277 relay, keep the dim-code detection and
 * self-heal; the C4-V-ROSW120 outlet has its own definition and no type.
 */
export const C4_MODEL_TYPES: Record<string, C4DeviceType> = {
    "C4-APD120": "dimmer",
    "C4-FPD120": "dimmer",
    "C4-KD120": "keypaddim",
    "C4-KC120277": "keypad",
};

/** The device type a model fixes, or undefined for an unlisted (or inherited property) name. */
export function modelDeviceType(model: unknown): C4DeviceType | undefined {
    return typeof model === "string" && Object.hasOwn(C4_MODEL_TYPES, model) ? C4_MODEL_TYPES[model] : undefined;
}

export interface C4ModelType {
    model: string;
    type: C4DeviceType;
}

/**
 * The type fixed by the device's reported model, or undefined while the model
 * is unknown or names no fixed type. The model is the first listed one of:
 * the one applyC4Identity stored in meta, the published c4_model, and a
 * modelID it rewrote. An unlisted model never shadows a listed one further
 * down, so a stray unlisted report can't switch typing off.
 */
export function c4ModelType(device: Zh.Device | undefined, state?: KeyValue): C4ModelType | undefined {
    const candidates: unknown[] = [device?.meta.c4_model, state?.c4_model, device?.modelID];
    const model = candidates.find((candidate): candidate is string => typeof candidate === "string" && Object.hasOwn(C4_IDENTITY_MODELS, candidate));
    const type = modelDeviceType(model);
    return type && model ? {model, type} : undefined;
}

/**
 * The device type a dim code maps to, or undefined for an unlisted code. The
 * code comes from the device, so only own keys count: "constructor" or
 * "__proto__" must not resolve to an inherited property.
 */
export function dimCodeType(dimCode: string): C4DeviceType | undefined {
    return Object.hasOwn(DIM_TYPE_MAP, dimCode) ? DIM_TYPE_MAP[dimCode] : undefined;
}

/** Determine device type from c4.dmx.dim response text: any dim code means a load, no response means keypad. */
export function classifyDeviceType(dimResponseText?: string | null): C4DeviceType {
    const dimType = parseDimResponse(dimResponseText);
    if (dimType) {
        return dimCodeType(dimType) ?? "keypaddim";
    }
    return "keypad";
}

/**
 * True for an explicit "no load" answer to the dim probe ("n01", or the
 * generic error form "v<NN>"): the device is reachable but drives no load.
 */
export function isC4DimNegativeResponse(rawText?: string | null): boolean {
    if (!rawText) return false;
    return /^0r[0-9a-fA-F]{4}\s+(?:n01|v\d{2})(?:\s|$)/.test(rawText);
}

export interface C4DimProbeOutcome {
    kind: "heal" | "negative" | "silent";
    dimCode?: string;
}

/** "heal" = a dim code answer (proves a load type), "negative" = explicit no-load answer, "silent" = timeout. */
export function classifyDimProbeResponse(rawText?: string | null): C4DimProbeOutcome {
    if (rawText == null) return {kind: "silent"};
    const dimCode = parseDimResponse(rawText);
    if (dimCode) return {kind: "heal", dimCode};
    if (isC4DimNegativeResponse(rawText)) return {kind: "negative"};
    return {kind: "silent"};
}

// A dim answer proves a load type, but silence may just be a transient
// timeout, so only keypad verdicts carry an assumed/confirmed marker.

export const C4_CONFIDENCE_CONFIRMED = "confirmed";
export const C4_CONFIDENCE_ASSUMED = "assumed";

/** Consecutive silent dim probes required to upgrade an assumed keypad to confirmed (and stop probing it). */
export const C4_MAX_SILENT_PROBES = 3;

/** Persisted device.meta keys (frozen contract): c4_device_type, c4_type_confidence, c4_dim_code, c4_silent_probes. */
export type C4Meta = Record<string, unknown>;

/** Any keypad verdict without an explicit "confirmed" marker (including legacy state) is assumed. */
export function effectiveConfidence(meta?: C4Meta): string {
    if (meta && meta.c4_type_confidence === C4_CONFIDENCE_CONFIRMED) {
        return C4_CONFIDENCE_CONFIRMED;
    }
    return C4_CONFIDENCE_ASSUMED;
}

export interface C4HealEvidence {
    dimCode?: string | null;
    ls?: boolean;
    paddle?: boolean;
    // The ls or paddle evidence came from a legacy c4.dm.* frame.
    legacy?: boolean;
}

/**
 * A dim answer is authoritative; ls or paddle telemetry only proves a load
 * exists, so it upgrades a keypad to keypaddim but never downgrades a load type.
 */
export function healTypeFromEvidence(currentType: string | undefined | null, evidence: C4HealEvidence): C4DeviceType | null {
    if (evidence && evidence.dimCode != null) {
        const healed = dimCodeType(evidence.dimCode) ?? "keypaddim";
        return healed !== currentType ? healed : null;
    }
    if (evidence && (evidence.ls || evidence.paddle)) {
        if (currentType === "keypad" || currentType == null) return "keypaddim";
        return null;
    }
    return null;
}

export function getButtonsForDeviceType(deviceType?: string | null): readonly C4Button[] {
    if (deviceType === "dimmer") {
        return BUTTONS.filter((b) => b.idx === 2 || b.idx === 5);
    }
    return BUTTONS; // keypaddim and keypad use all 6 slots
}

export function buildLedColorState(buttonIdx: number, suffix: string, hexColor: string): Record<string, string> {
    return {[`c4_led_${buttonIdx}_${suffix}`]: hexColor};
}

export function isValidColorHex(str: string): boolean {
    return /^[0-9a-f]{6}$/.test(str);
}

export function normalizeColorHex(str: string): string {
    return str.replace("#", "").toLowerCase();
}

export const MODEL_NAMES: Record<string, string> = {
    dimmer: "C4-APD120",
    keypaddim: "C4-KD120",
    keypad: "C4-KC120277",
};

export const MODEL_DESCRIPTIONS: Record<string, string> = {
    dimmer: "Control4 Adaptive Phase Dimmer",
    keypaddim: "Control4 Keypad Dimmer",
    keypad: "Control4 Configurable Keypad",
};

export const GENBASIC_ATTRS: readonly string[] = [
    "zclVersion",
    "applicationVersion",
    "stackVersion",
    "hwVersion",
    "manufacturerName",
    "modelId",
    "dateCode",
    "powerSource",
    "swBuildId",
];

// Everything below performs I/O against the device via Endpoint.zclCommand.

/**
 * True when a frame body is printable ASCII (0x20-0x7E) only. The check is on
 * code points: Buffer.from(text, "ascii") keeps only the low byte of each one,
 * so a character such as U+010A would otherwise go out as a bare LF and end
 * the frame early, letting the rest smuggle in a second command.
 */
export function isPrintableC4Text(text: string): boolean {
    return /^[\x20-\x7e]*$/.test(text);
}

/** The first byte of every C4 text line, "0", read as a ZCL frame control byte */
const C4_TEXT_FRAME_CONTROL = 0x30;

type C4ZclCommand = Parameters<Zh.Endpoint["zclCommand"]>[1];
type C4ZclPayload = Parameters<Zh.Endpoint["zclCommand"]>[2];

/**
 * A C4 text line has no ZCL framing of its own, but its first three bytes
 * have the shape of a ZCL header, so Endpoint.zclCommand can put the exact
 * same bytes on the air that a raw APS send did (this is how upstream
 * Zigbee2MQTT talks to the SR260):
 *
 *   byte 0, "0" (0x30)   frame control: frame type 0 (global), not
 *                        manufacturer specific (so no manufacturer code is
 *                        inserted), direction 0 (client to server), disable
 *                        default response (0x10), reserved bits = 1 (0x20)
 *   byte 1, "s" or "g"   transaction sequence number
 *   byte 2               command ID (the first hex digit of the C4 sequence)
 *   bytes 3 and up       payload, written verbatim by the command's write()
 *
 * herdsman serializes that header as those three bytes and then, for a
 * global frame, calls write(), so the APS payload is byte for byte the text.
 * It goes out on the same cluster (0x0001) and, through the profileId
 * option, the same profile (0xC25C) as before.
 */
export function c4TextZclCommand(commandId: number): C4ZclCommand {
    return {
        ID: commandId,
        name: "c4Text",
        parse: () => ({}),
        write: (buffalo: {writeBuffer: (data: Buffer, length: number) => void}, payload: {data: Buffer}) =>
            buffalo.writeBuffer(payload.data, payload.data.length),
    } as unknown as C4ZclCommand;
}

export async function sendC4Raw(device: Zh.Device, text: string): Promise<string> {
    // The only control characters a frame may hold are its own CRLF terminator.
    const body = text.endsWith("\r\n") ? text.slice(0, -2) : text;
    if (!isPrintableC4Text(body)) {
        throw new Error(`C4 command text must be printable ASCII (0x20-0x7E), got ${c4LogText(body)}`);
    }

    const frame = Buffer.from(text, "ascii");
    // Only a line that opens with "0" and two more bytes maps onto a ZCL header (see c4TextZclCommand).
    if (frame.length < 3 || frame[0] !== C4_TEXT_FRAME_CONTROL) {
        throw new Error(`C4 command text must start with "0" and a two-character prefix, got ${c4LogText(body)}`);
    }

    const ep = device.getEndpoint(1);
    if (!ep) throw new Error("Endpoint 1 not found on device");

    await ep.zclCommand(C4_CLUSTER, c4TextZclCommand(frame[2]), {data: frame.subarray(3)} as unknown as C4ZclPayload, {
        profileId: C4_MIB_PROFILE,
        timeout: 10000,
        sendPolicy: "immediate",
        transactionSequenceNumber: frame[1],
        reservedBits: 1,
        disableDefaultResponse: true,
        // The reply is a text line from endpoint 197, matched by the pending-query waiters, not a ZCL response.
        disableResponse: true,
    });
    return text.trim();
}

export async function sendC4(device: Zh.Device, cmdBody: string): Promise<string> {
    const seq = nextSeq();
    return await sendC4Raw(device, formatSetCommand(seq, cmdBody));
}

export async function queryC4(device: Zh.Device, cmdBody: string): Promise<string> {
    const seq = nextSeq();
    // Noted before sending: the reply can arrive before the send resolves.
    if (isC4AmbientRead(cmdBody)) noteC4AmbientRead(device.ieeeAddr, seq);
    return await sendC4Raw(device, formatGetCommand(seq, cmdBody));
}

// Queries go out on EP 1 but responses arrive from EP 197, so awaitable
// queries register a waiter; the raw fromZigbee handler resolves it when
// the matching response arrives. The sequence number is global and sent in
// the clear, so a waiter is bound to the queried device's IEEE address and
// command: a reply from any other device, or one answering a different
// command, can't resolve it (bharat/homeassistant-control4-zigbee#241).
interface C4PendingQuery {
    ieeeAddr: string;
    command: string;
    settle: (responseText: string | null) => void;
}

const pendingQueries = new Map<string, C4PendingQuery>();

function pendingQueryKey(ieeeAddr: string, seq: string): string {
    return `${ieeeAddr}/${seq.toLowerCase()}`;
}

/**
 * True when a reply could answer a query for `command`. A success reply
 * ("0r<seq> 000 <command> <data>") must echo the queried command; an error
 * reply ("0r<seq> n01", "0r<seq> v01") carries no echo and is accepted.
 */
export function isPlausibleC4Reply(responseText: string, command: string): boolean {
    const match = /^0r[0-9a-fA-F]{4}\s+(\S+)(?:\s+(\S+))?/.exec(responseText);
    if (!match) return false;
    if (match[1] !== "000") return true;
    return match[2] === undefined || match[2] === command;
}

/**
 * Resolve the query `ieeeAddr` has pending under response sequence `seq`.
 * Returns true when that device had such a waiter and the reply plausibly
 * answers its command.
 */
export function resolveC4PendingQuery(seq: string, responseText: string, ieeeAddr: string | undefined): boolean {
    if (!ieeeAddr) return false;
    const pending = pendingQueries.get(pendingQueryKey(ieeeAddr, seq));
    if (!pending || pending.ieeeAddr !== ieeeAddr) return false;
    if (!isPlausibleC4Reply(responseText, pending.command)) {
        logger.debug(`${ieeeAddr}: reply for seq ${seq} doesn't answer ${pending.command}, ignored`, NS);
        return false;
    }
    pending.settle(responseText);
    return true;
}

/** Give up every query pending for a device (it left or was removed). */
function abandonC4PendingQueries(ieeeAddr: string): void {
    for (const pending of [...pendingQueries.values()]) {
        if (pending.ieeeAddr === ieeeAddr) pending.settle(null);
    }
}

// Ambient light reads sent here aren't recorded for the ambient_light key
// (only c4_query's are); nothing sends "c4.dmx.amb 00" through this path.
export async function queryC4WithResponse(device: Zh.Device, cmdBody: string, timeoutMs = 3000): Promise<string | null> {
    const seq = nextSeq();
    const key = pendingQueryKey(device.ieeeAddr, seq);

    return await new Promise((resolve) => {
        let settled = false;
        const settle = (responseText: string | null): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (pendingQueries.get(key)?.settle === settle) pendingQueries.delete(key);
            resolve(responseText);
        };

        const timer = setTimeout(() => {
            logger.warning(`Timeout for seq ${seq}: ${c4LogText(cmdBody)}`, NS);
            settle(null);
        }, timeoutMs);

        pendingQueries.set(key, {ieeeAddr: device.ieeeAddr, command: cmdBody.trim().split(/\s+/)[0], settle});

        sendC4Raw(device, formatGetCommand(seq, cmdBody)).catch((err) => {
            logger.warning(`Send failed for seq ${seq}: ${(err as Error).message}`, NS);
            settle(null);
        });
    });
}

export interface C4Detection {
    deviceType: C4DeviceType;
    dimCode: string | null;
    confidence: string;
    /** Set when the type came from the device's reported model rather than the dim code. */
    model?: string;
}

/**
 * Identify the device type. A known model (C4_MODEL_TYPES) decides it;
 * otherwise a single c4.dmx.dim query does: "01" → dimmer, "02" → keypaddim,
 * error/no answer → keypad. The dim code is read and returned either way.
 */
export async function detectDeviceType(device: Zh.Device): Promise<C4Detection> {
    logger.info(`Probing device ${device.ieeeAddr}...`, NS);

    const dimResp = await queryC4WithResponse(device, "c4.dmx.dim", 3000);
    logger.info(`c4.dmx.dim response: ${dimResp ? c4LogText(dimResp) : "(timeout)"}`, NS);

    const dimCode = parseDimResponse(dimResp);

    const typed = c4ModelType(device);
    if (typed) {
        logger.info(`Device type: ${typed.type} (reported model ${typed.model})`, NS);
        return {deviceType: typed.type, dimCode, confidence: C4_CONFIDENCE_CONFIRMED, model: typed.model};
    }

    const deviceType = classifyDeviceType(dimResp);

    // A dim answer proves the load type; a no-answer keypad verdict may be a
    // transient timeout, so it stays low-confidence for later self-heal.
    const confidence = dimCode ? C4_CONFIDENCE_CONFIRMED : C4_CONFIDENCE_ASSUMED;
    logger.info(`Device type: ${deviceType} (confidence: ${confidence})`, NS);
    return {deviceType, dimCode, confidence};
}

/** Read all LED colors stored in device firmware (persisted across power cycles) as a state update. */
export async function readStoredColors(device: Zh.Device, deviceType?: string | null): Promise<KeyValue> {
    const buttons = getButtonsForDeviceType(deviceType);

    const state: KeyValue = {};
    for (const btn of buttons) {
        for (const [mode, suffix] of [
            ["03", "on"],
            ["04", "off"],
        ]) {
            const resp = await queryC4WithResponse(device, `c4.dmx.led ${btn.id} ${mode}`, 2000);
            const hex = parseLedColorResponse(resp);
            if (hex) {
                Object.assign(state, buildLedColorState(btn.idx, suffix, hex));
                logger.debug(`LED ${btn.id} mode ${mode}: #${hex}`, NS);
            } else {
                logger.debug(`LED ${btn.id} mode ${mode}: no response`, NS);
            }
        }
    }
    return state;
}

// Reverse maps for read-back verification (issue #145): firmware value →
// the name the control4_dimmers integration publishes and compares. Each
// table must EXACTLY invert the integration's _BEHAVIOR_TO_FIRMWARE /
// _LED_MODE_TO_FIRMWARE; a wrong entry makes verify report a false mismatch
// on a correctly-configured device. Values are hardware-confirmed (#145).

/** Firmware button behavior (read via "c4.dmx.btn NN 01") → integration behavior name. */
export const BEHAVIOR_FROM_FIRMWARE: Record<string, string> = {
    "00": "load_on",
    "01": "load_off",
    "02": "toggle_load",
    "03": "keypad",
};

/**
 * Firmware LED mode (the param-01 selector, read via "c4.dmx.led NN 01") →
 * integration mode name. Firmware "programmed" (00) is called "fixed" on the
 * HA side, but the integration compares against the firmware name.
 */
export const LED_MODE_FROM_FIRMWARE: Record<string, string> = {
    "00": "programmed",
    "01": "follow_load",
    "02": "push_release",
};

/**
 * Parse a single-byte parameter read response:
 * "0r<seq> 000 c4.dmx.led 02" → "02" (normalized 2-digit lowercase hex) or
 * null. The 1-2 hex-digit anchor cannot match a 6-digit color response, so a
 * crossed-up reply parses as null rather than garbage.
 */
export function parseParamResponse(cmd: "led" | "btn", responseText?: string | null): string | null {
    if (!responseText) return null;
    const match = responseText.match(new RegExp(`^0r[0-9a-fA-F]{4}\\s+000 c4\\.dmx\\.${cmd} ([0-9a-fA-F]{1,2})\\s*$`));
    if (!match) return null;
    return match[1].toLowerCase().padStart(2, "0");
}

/**
 * Read one slot's stored config for read-back verification (issue #145):
 * on/off LED colors, the LED mode selector, and the button behavior, as the
 * exact state keys the control4_dimmers integration ingests. A key is absent
 * when its read timed out (the integration skips absent fields as unreadable
 * rather than treating them as drift). An unmapped firmware value is
 * published raw so it surfaces as a loud mismatch the integration can
 * re-push, instead of silently passing verification.
 */
export async function readStoredSlotConfig(device: Zh.Device, slotId: number): Promise<KeyValue> {
    const btn = BUTTONS.find((b) => b.idx === slotId);
    if (!btn) throw new Error(`Invalid slot id ${slotId}, expected 1-${BUTTONS.length}`);

    const state: KeyValue = {};

    for (const [mode, suffix] of [
        ["03", "on"],
        ["04", "off"],
    ]) {
        const resp = await queryC4WithResponse(device, `c4.dmx.led ${btn.id} ${mode}`, 2000);
        const hex = parseLedColorResponse(resp);
        if (hex) state[`c4_led_${slotId}_${suffix}`] = hex;
        else logger.debug(`Slot ${slotId} LED ${suffix} color: no response`, NS);
    }

    const modeResp = await queryC4WithResponse(device, `c4.dmx.led ${btn.id} 01`, 2000);
    const modeVal = parseParamResponse("led", modeResp);
    if (modeVal) {
        const modeName = LED_MODE_FROM_FIRMWARE[modeVal];
        if (!modeName) logger.warning(`Slot ${slotId} LED mode read returned unknown value ${modeVal}`, NS);
        state[`button_${slotId}_led_mode`] = modeName ?? modeVal;
    } else {
        logger.debug(`Slot ${slotId} LED mode: no response`, NS);
    }

    const behaviorResp = await queryC4WithResponse(device, `c4.dmx.btn ${btn.id} 01`, 2000);
    const behaviorVal = parseParamResponse("btn", behaviorResp);
    if (behaviorVal) {
        const behaviorName = BEHAVIOR_FROM_FIRMWARE[behaviorVal];
        if (!behaviorName) logger.warning(`Slot ${slotId} behavior read returned unknown value ${behaviorVal}`, NS);
        state[`button_${slotId}_behavior`] = behaviorName ?? behaviorVal;
    } else {
        logger.debug(`Slot ${slotId} behavior: no response`, NS);
    }

    return state;
}

export const C4_STATE_READ_DEBOUNCE_MS = 750;

const c4StateReadTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const C4_LOAD_STATE_DEBOUNCE_MS = 500;

interface C4LoadStateEntry {
    level: number;
    timer: ReturnType<typeof setTimeout> | null;
}

const c4LoadStateTimers = new Map<string, C4LoadStateEntry>();

// Timestamp (ms) of the most recent ls frame per device, so the fallback
// ZCL read can be skipped when telemetry already refreshed the state.
const c4LastLsSeen = new Map<string, number>();

/**
 * True once herdsman has removed the device (it left the network or was
 * removed by the user). Its save() then throws, so timers bail out instead.
 */
export function isC4DeviceGone(device: Zh.Device): boolean {
    return device.isDeleted === true;
}

/** Save the device, logging rather than throwing; skipped for a removed device. Returns true when saved. */
function saveC4Device(device: Zh.Device): boolean {
    if (typeof device.save !== "function" || isC4DeviceGone(device)) return false;
    try {
        device.save();
        return true;
    } catch (err) {
        logger.warning(`Saving ${device.ieeeAddr} failed: ${(err as Error).message}`, NS);
        return false;
    }
}

/**
 * Trailing-edge throttle of ls telemetry: each frame resets the timer, so the
 * final publish always carries the settled level and electrical readings.
 * Level 0 publishes OFF with no brightness key, preserving the last-on level.
 */
export function scheduleC4LoadStatePublish(device: Zh.Device | undefined, level: number, publish: Publish, telemetry?: KeyValue | null): void {
    if (!device) return;

    const key = device.ieeeAddr;
    c4LastLsSeen.set(key, Date.now());

    const existing = c4LoadStateTimers.get(key);
    if (existing?.timer) clearTimeout(existing.timer);

    const entry: C4LoadStateEntry = {level, timer: null};
    entry.timer = setTimeout(() => {
        // A timer callback has no caller to catch for it: never let it throw.
        try {
            if (c4LoadStateTimers.get(key) === entry) c4LoadStateTimers.delete(key);
            if (isC4DeviceGone(device)) return;
            const lvl = entry.level;
            const loadState = lvl > 0 ? {state: "ON", brightness: Math.round((lvl * 255) / 100)} : {state: "OFF"};
            publish(telemetry ? {...loadState, ...telemetry} : loadState);
        } catch (err) {
            logger.warning(`Load state publish failed for ${key}: ${(err as Error).message}`, NS);
        }
    }, C4_LOAD_STATE_DEBOUNCE_MS);

    c4LoadStateTimers.set(key, entry);
}

/**
 * Debounced ZCL read of the load on/off + level (C4 devices support no
 * attribute reporting); a fallback skipped when ls telemetry already
 * refreshed the state, and skipped entirely for loadless keypads.
 */
export function scheduleC4StateRead(device: Zh.Device | undefined, deviceType?: string | null): void {
    if (!device) return;

    if (deviceType === "keypad") return;

    const key = device.ieeeAddr;
    const scheduledAt = Date.now();
    const existing = c4StateReadTimers.get(key);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(async () => {
        c4StateReadTimers.delete(key);
        if (isC4DeviceGone(device)) return;

        const lastLs = c4LastLsSeen.get(key);
        if (lastLs !== undefined && lastLs > scheduledAt) {
            logger.debug(`Skipping ZCL read for ${key}; ls telemetry already refreshed state`, NS);
            return;
        }

        let ep1: Zh.Endpoint | undefined;
        try {
            ep1 = device.getEndpoint(1);
        } catch (err) {
            logger.debug(`getEndpoint(1) failed: ${(err as Error).message}`, NS);
            return;
        }
        if (!ep1) return;

        try {
            await ep1.read("genOnOff", ["onOff"]);
        } catch (err) {
            logger.debug(`genOnOff read failed: ${(err as Error).message}`, NS);
        }
        try {
            await ep1.read("genLevelCtrl", ["currentLevel"]);
        } catch (err) {
            logger.debug(`genLevelCtrl read failed: ${(err as Error).message}`, NS);
        }
    }, C4_STATE_READ_DEBOUNCE_MS);

    c4StateReadTimers.set(key, timer);
}

// Self-heal for keypad verdicts caused by a silent dim-probe timeout: passive
// load evidence reclassifies immediately, and assumed keypads get an active
// re-probe campaign; confirmed keypads are never re-probed.

/** Jitter window for the first probe, spreading radio traffic so a fleet does not all probe at once on startup. */
export const C4_PROBE_INITIAL_MAX_MS = 60000;

/** Base gap between silent probes; doubled after each additional silence. */
export const C4_PROBE_BACKOFF_MS = 30000;

interface C4ProbeCampaign {
    silentCount: number;
    timer: ReturnType<typeof setTimeout> | null;
}

const c4ProbeCampaigns = new Map<string, C4ProbeCampaign>();

interface C4MetaFields {
    type?: string;
    confidence?: string;
    dimCode?: string | null;
    silentProbes?: number;
}

/** Write the given fields to device.meta, saving only when one of them actually changed. */
function persistC4Meta(device: Zh.Device, fields: C4MetaFields): void {
    const updates: [string, unknown][] = [
        ["c4_device_type", fields.type],
        ["c4_type_confidence", fields.confidence],
        ["c4_dim_code", fields.dimCode],
        ["c4_silent_probes", fields.silentProbes],
    ];
    let dirty = false;
    for (const [key, value] of updates) {
        if (value !== undefined && device.meta[key] !== value) {
            device.meta[key] = value;
            dirty = true;
        }
    }
    if (dirty) saveC4Device(device);
}

function stopC4ProbeCampaign(device: Zh.Device): void {
    const campaign = c4ProbeCampaigns.get(device.ieeeAddr);
    if (campaign?.timer) clearTimeout(campaign.timer);
    c4ProbeCampaigns.delete(device.ieeeAddr);
}

// Diagnostic and read-back commands each send a burst of queries; a
// repeated publish while one is still running is refused rather than
// stacking a second burst on the same device.
//
// Each running operation holds a unique token, so a run that outlives a
// "stop" can't release the guard of a newer run.
const c4InFlight = new Map<string, symbol>();

/**
 * Run `fn` unless `operation` is already running for this device, in which
 * case throw. `operation` may carry an argument (such as a slot id) when
 * different arguments are independent.
 */
export async function withC4InFlightGuard<T>(device: Zh.Device, operation: string, fn: () => Promise<T>): Promise<T> {
    const key = `${device.ieeeAddr}/${operation}`;
    if (c4InFlight.has(key)) throw new Error(`${operation} is already running for ${device.ieeeAddr}`);
    const token = Symbol(key);
    c4InFlight.set(key, token);
    try {
        return await fn();
    } finally {
        if (c4InFlight.get(key) === token) c4InFlight.delete(key);
    }
}

/**
 * Drop every timer and in-memory record kept for a device. Called on the
 * definition's "stop" event, which Zigbee2MQTT sends when the device leaves
 * the network or is removed, so nothing keeps running against a removed device.
 */
export function clearC4DeviceState(ieeeAddr: string): void {
    const campaign = c4ProbeCampaigns.get(ieeeAddr);
    if (campaign?.timer) clearTimeout(campaign.timer);
    c4ProbeCampaigns.delete(ieeeAddr);

    const readTimer = c4StateReadTimers.get(ieeeAddr);
    if (readTimer) clearTimeout(readTimer);
    c4StateReadTimers.delete(ieeeAddr);

    const loadEntry = c4LoadStateTimers.get(ieeeAddr);
    if (loadEntry?.timer) clearTimeout(loadEntry.timer);
    c4LoadStateTimers.delete(ieeeAddr);

    c4LastLsSeen.delete(ieeeAddr);
    c4LastFrameWarning.delete(ieeeAddr);
    c4LastIdentityPersist.delete(ieeeAddr);
    c4LastDimHealPersist.delete(ieeeAddr);
    abandonC4PendingQueries(ieeeAddr);
    forgetC4AmbientReads(ieeeAddr);
    for (const key of [...c4InFlight.keys()]) {
        if (key.startsWith(`${ieeeAddr}/`)) c4InFlight.delete(key);
    }
    loggedModelConflicts.delete(ieeeAddr);
}

/** Reset all in-memory self-heal campaign and persist rate-limit state (for testing). */
export function resetC4HealState(): void {
    for (const campaign of c4ProbeCampaigns.values()) {
        if (campaign.timer) clearTimeout(campaign.timer);
    }
    c4ProbeCampaigns.clear();
    c4LastIdentityPersist.clear();
    c4LastDimHealPersist.clear();
    loggedModelConflicts.clear();
    c4LastFrameWarning.clear();
    c4AmbientReads.clear();
}

/**
 * Reclassify from load evidence, persist, and return the state fragment to
 * publish (null when no correction is warranted). Idempotent, so the probe
 * and response paths can both observe the same answer without double publishing.
 */
export function applyC4Heal(
    device: Zh.Device | undefined,
    currentType: string | undefined | null,
    evidence: C4HealEvidence,
    publish?: Publish,
): KeyValue | null {
    if (!device) return null;

    // A known model fixes the type: evidence can't move the device away from
    // it, only bring a stale stored type back to it.
    if (c4ModelType(device)) return applyC4ModelType(device, {c4_device_type: currentType}, publish) ?? null;

    const newType = healTypeFromEvidence(currentType, evidence);
    if (!newType) return null;

    const already = device.meta.c4_device_type === newType && device.meta.c4_type_confidence === C4_CONFIDENCE_CONFIRMED;
    if (already) return null;

    // Dim answers can flip a load type back and forth (01 dimmer, 02
    // keypaddim), each flip a database write: take one per interval.
    const dimHeal = evidence.dimCode != null;
    if (dimHeal && !c4PersistDue(c4LastDimHealPersist, device.ieeeAddr)) {
        logger.debug(`${device.ieeeAddr}: type change to ${newType} deferred (rate limited)`, NS);
        return null;
    }
    if (dimHeal) c4LastDimHealPersist.set(device.ieeeAddr, Date.now());

    const dimCode = evidence.dimCode != null ? evidence.dimCode : ((device.meta.c4_dim_code as string | null) ?? null);
    let evidenceDesc: string;
    if (evidence.dimCode != null) {
        evidenceDesc = `c4.dmx.dim answer ${evidence.dimCode}`;
    } else if (evidence.paddle) {
        evidenceDesc = evidence.legacy ? "legacy c4.dm. paddle telemetry" : "c4.dmx.bp local load paddle telemetry";
    } else {
        evidenceDesc = evidence.legacy ? "legacy c4.dm.t0c load telemetry" : "c4.dmx.ls load telemetry";
    }

    logger.info(`${device.ieeeAddr}: ${currentType ?? "(none)"} -> ${newType} (evidence: ${evidenceDesc})`, NS);

    persistC4Meta(device, {type: newType, confidence: C4_CONFIDENCE_CONFIRMED, dimCode});
    stopC4ProbeCampaign(device);

    const state: KeyValue = {
        c4_device_type: newType,
        c4_detect_result: {
            ieee_address: device.ieeeAddr,
            device_type: newType,
            confidence: C4_CONFIDENCE_CONFIRMED,
            dim_code: dimCode,
            model: MODEL_NAMES[newType] ?? "unknown",
            description: MODEL_DESCRIPTIONS[newType] ?? "Unknown Control4 device",
            healed: true,
            evidence: evidenceDesc,
        },
    };

    if (publish) publish(state);
    return state;
}

/**
 * Type a device from its reported model (C4_MODEL_TYPES) and return the state
 * fragment to publish, or undefined when nothing needs correcting. Corrects
 * the stored type and confidence when they disagree with the model, and the
 * published type when `state` carries a different c4_device_type, so a device
 * typed wrongly before its model was known is fixed without a re-pair.
 * Idempotent, so the identity report (about once a minute) can call it freely.
 */
export function applyC4ModelType(device: Zh.Device | undefined, state?: KeyValue, publish?: Publish): KeyValue | undefined {
    if (!device) return undefined;
    const typed = c4ModelType(device, state);
    if (!typed) return undefined;
    const {model, type} = typed;

    const metaCurrent = device.meta.c4_device_type === type && device.meta.c4_type_confidence === C4_CONFIDENCE_CONFIRMED;
    const publishedType = state?.c4_device_type as string | undefined | null;
    const publishedStale = publishedType != null && publishedType !== type;
    if (metaCurrent && !publishedStale) return undefined;

    const previous = publishedType ?? (device.meta.c4_device_type as string | undefined);
    if (!metaCurrent) {
        logger.info(`${device.ieeeAddr}: ${previous ?? "(none)"} -> ${type} (reported model ${model})`, NS);
        persistC4Meta(device, {type, confidence: C4_CONFIDENCE_CONFIRMED});
    }
    stopC4ProbeCampaign(device);

    const result: KeyValue = {
        c4_device_type: type,
        c4_detect_result: {
            ieee_address: device.ieeeAddr,
            device_type: type,
            confidence: C4_CONFIDENCE_CONFIRMED,
            dim_code: (device.meta.c4_dim_code as string | null | undefined) ?? null,
            model,
            description: MODEL_DESCRIPTIONS[type],
            healed: previous != null && previous !== type,
            evidence: `reported model ${model}`,
        },
    };

    if (publish) publish(result);
    return result;
}

function markConfirmedC4Keypad(device: Zh.Device, publish?: Publish, opts: {evidence?: string; logReason?: string} = {}): void {
    const evidence = opts.evidence ?? `${C4_MAX_SILENT_PROBES} consecutive silent c4.dmx.dim probes`;
    const logReason = opts.logReason ?? `keypad confirmed after ${C4_MAX_SILENT_PROBES} silent c4.dmx.dim probes`;

    persistC4Meta(device, {confidence: C4_CONFIDENCE_CONFIRMED});
    logger.info(`${device.ieeeAddr}: ${logReason}`, NS);

    if (publish) {
        publish({
            c4_detect_result: {
                ieee_address: device.ieeeAddr,
                device_type: "keypad",
                confidence: C4_CONFIDENCE_CONFIRMED,
                dim_code: null,
                model: MODEL_NAMES.keypad,
                description: MODEL_DESCRIPTIONS.keypad,
                healed: false,
                evidence,
            },
        });
    }
}

// probeFn may also return a bare dim code string or null (legacy test seam).
function normalizeProbeOutcome(result: C4DimProbeOutcome | string | null | undefined): C4DimProbeOutcome {
    if (result == null) return {kind: "silent"};
    if (typeof result === "object") return result;
    return {kind: "heal", dimCode: result};
}

export interface C4ProbeCampaignOpts {
    probeFn?: (device: Zh.Device) => Promise<C4DimProbeOutcome | string | null>;
    random?: () => number;
    initialMaxMs?: number;
    backoffMs?: number;
    publish?: Publish;
}

/**
 * Start (once per process) the active dim-probe campaign for an assumed
 * keypad: a jittered first probe, then exponential backoff, until a dim answer
 * heals it or C4_MAX_SILENT_PROBES silences confirm it.
 */
export function scheduleC4ProbeCampaign(
    device: Zh.Device | undefined,
    deviceType: string | undefined | null,
    publish?: Publish,
    opts: C4ProbeCampaignOpts = {},
): void {
    if (!device) return;
    if (deviceType !== "keypad") return;
    if (c4ModelType(device)) return; // The model decides the type; probing can't change it.
    if (effectiveConfidence(device.meta) === C4_CONFIDENCE_CONFIRMED) return;
    if (c4ProbeCampaigns.has(device.ieeeAddr)) return;

    const probeFn = opts.probeFn ?? (async (dev: Zh.Device) => classifyDimProbeResponse(await queryC4WithResponse(dev, "c4.dmx.dim", 3000)));
    const random = opts.random ?? Math.random;
    const initialMaxMs = opts.initialMaxMs ?? C4_PROBE_INITIAL_MAX_MS;
    const backoffMs = opts.backoffMs ?? C4_PROBE_BACKOFF_MS;

    const campaign: C4ProbeCampaign = {silentCount: (device.meta.c4_silent_probes as number | undefined) ?? 0, timer: null};
    c4ProbeCampaigns.set(device.ieeeAddr, campaign);

    // The campaign is live while it is still the one registered for this
    // device and herdsman hasn't removed the device: a "stop" event (leave or
    // removal) clears the registration, and a removed device's save() throws.
    const ieeeAddr = device.ieeeAddr;
    const isLive = (): boolean => c4ProbeCampaigns.get(ieeeAddr) === campaign && !isC4DeviceGone(device);
    const end = (): void => {
        if (c4ProbeCampaigns.get(ieeeAddr) === campaign) c4ProbeCampaigns.delete(ieeeAddr);
    };

    // Runs from a timer, where nothing catches a rejection (and an unhandled
    // rejection ends the Zigbee2MQTT process), so it must never throw.
    const runProbe = async (): Promise<void> => {
        campaign.timer = null;
        try {
            if (!isLive()) return end();

            let outcome: C4DimProbeOutcome;
            try {
                outcome = normalizeProbeOutcome(await probeFn(device));
            } catch (err) {
                logger.warning(`Probe failed for ${ieeeAddr}: ${(err as Error).message}`, NS);
                outcome = {kind: "silent"};
            }

            // The device may have left or been removed while the probe was out.
            if (!isLive()) return end();

            // The model may have become known since the campaign started; once
            // it is, it decides the type and the probe answer no longer matters.
            if (c4ModelType(device)) {
                applyC4ModelType(device, {c4_device_type: deviceType}, publish);
                return end();
            }

            if (outcome.kind === "heal") {
                // The dim response also flows through the raw fromZigbee handler;
                // applyC4Heal is idempotent so both paths can observe the answer.
                applyC4Heal(device, deviceType, {dimCode: outcome.dimCode}, publish);
                return end();
            }

            if (outcome.kind === "negative") {
                // An explicit no-load answer is proof, not silence: confirm now
                // instead of burning the silent-probe budget.
                markConfirmedC4Keypad(device, publish, {
                    logReason: "keypad confirmed by explicit n01 answer",
                    evidence: "explicit n01 answer",
                });
                return end();
            }

            campaign.silentCount += 1;
            persistC4Meta(device, {silentProbes: campaign.silentCount});

            if (campaign.silentCount >= C4_MAX_SILENT_PROBES) {
                markConfirmedC4Keypad(device, publish);
                return end();
            }

            campaign.timer = setTimeout(runProbe, backoffMs * 2 ** (campaign.silentCount - 1));
        } catch (err) {
            logger.warning(`Probe campaign for ${ieeeAddr} stopped: ${(err as Error).message}`, NS);
            end();
        }
    };

    campaign.timer = setTimeout(runProbe, Math.floor(random() * initialMaxMs));
}

/**
 * Arm the self-heal probe campaign at bridge start, so quiet devices get probed
 * without having to emit traffic first; an absent classification counts as an
 * assumed keypad so a never-detected device is still probed. A device whose
 * model is known is never probed; a stored type its model contradicts is
 * corrected here, and the corrected type is published by the next identity
 * report or C4 message from the device.
 */
export function c4ArmProbeOnStart(device: Zh.Device | undefined, state: KeyValue | undefined, opts: C4ProbeCampaignOpts = {}): void {
    if (!device) return;

    if (c4ModelType(device, state)) {
        applyC4ModelType(device, state, opts.publish);
        return;
    }

    const currentType = (state?.c4_device_type as string | undefined) ?? (device.meta.c4_device_type as string | undefined) ?? "keypad";
    scheduleC4ProbeCampaign(device, currentType, opts.publish, opts);
}

export function c4DeviceLabel(device: Zh.Device | undefined): string {
    if (!device) return "?";
    const ieee = device.ieeeAddr ?? "?";
    const name = (device.meta.friendlyName as string | undefined) ?? undefined;
    return name ? `${ieee} (${name})` : ieee;
}
