import {Zcl} from "zigbee-herdsman";
import * as fz from "../converters/fromZigbee";
import * as tz from "../converters/toZigbee";
import * as c4 from "../lib/control4";
import * as exposes from "../lib/exposes";
import {logger} from "../lib/logger";
import * as m from "../lib/modernExtend";
import type {DefinitionWithExtend, Expose, Fz, KeyValue, KeyValueAny, ModernExtend, Tz, Zh} from "../lib/types";
import * as utils from "../lib/utils";
import {isDummyDevice} from "../lib/utils";

// genLevelCtrl uses a 0-100 scale instead of 0-254 (moveToLevel above 100 is ignored)
const vibrantLight = (args: m.LightArgs): ModernExtend => {
    const scale = (value: unknown, from: number, to: number) => (value == null ? value : Math.round((Number(value) * to) / from));
    const tzBrightness: Tz.Converter = {
        ...tz.light_onoff_brightness,
        convertSet: async (entity, key, value, meta) => {
            const {brightness_percent: percent, ...message} = meta.message;
            if (percent != null) message.brightness = utils.mapNumberRange(Number(percent), 0, 100, 0, 254);
            // A plain "on" makes the bulb go to full brightness instead of its previous level
            const onOff = typeof message.state === "string" ? message.state.toUpperCase() : undefined;
            if (
                message.brightness == null &&
                meta.state.brightness != null &&
                (onOff === "ON" || (onOff === "TOGGLE" && meta.state.state === "OFF"))
            ) {
                message.state = "ON";
                message.brightness = meta.state.brightness;
            }
            message.brightness = scale(message.brightness, 254, 100);
            const state = {...meta.state, brightness: scale(meta.state.brightness, 254, 100)};
            const result = await tz.light_onoff_brightness.convertSet(entity, key, value, {...meta, message, state});
            if (result && result.state?.brightness != null) result.state.brightness = scale(result.state.brightness, 100, 254);
            return result;
        },
    };
    const fzBrightness: Fz.Converter<"genLevelCtrl", undefined, ["attributeReport", "readResponse"]> = {
        ...fz.brightness,
        convert: (model, msg, publish, options, meta) => {
            const result = fz.brightness.convert(model, msg, publish, options, meta) as KeyValueAny;
            if (result?.brightness != null) result.brightness = scale(result.brightness, 100, 254);
            return result;
        },
    };
    const extend = m.light(args);
    extend.toZigbee = extend.toZigbee.map((c) => (c === tz.light_onoff_brightness ? tzBrightness : c));
    extend.fromZigbee = extend.fromZigbee.map((c) => (c === fz.brightness ? fzBrightness : c));
    return extend;
};

const e = exposes.presets;

// SR260 keys, indexed by the key code in its "c4.zr.bb/bh/be <code>" text frames
const sr260Keys = [
    "room_off",
    "watch",
    "control4",
    "listen",
    "list",
    "custom_1",
    "custom_2",
    "custom_3",
    "guide",
    "page_up",
    "page_down",
    "prev",
    "volume_up",
    "up",
    "channel_up",
    "left",
    "select",
    "right",
    "volume_down",
    "down",
    "channel_down",
    "mute",
    "info",
    "menu",
    "cancel",
    "rewind",
    "dvr",
    "fast_forward",
    "skip_back",
    "play",
    "skip_forward",
    "record",
    "pause",
    "stop",
    "red",
    "green",
    "yellow",
    "blue",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
    "star",
    "0",
    "pound",
];
const sr260Gestures: KeyValueAny = {"c4.zr.bb": "press", "c4.zr.bh": "hold", "c4.zr.be": "release"};

// The SR260 keeps rejoining until its controller identity (attributes 8-10 on cluster 0x0001,
// profile 0xC25D, endpoint 2) is answered. It also expects it back on its periodic check-in.
// Key presses and battery arrive as ASCII text on endpoint 0xC5, e.g. "0t422c sa c4.zr.bb 02 0000 0000".
const sr260 = (): ModernExtend => {
    const options = {profileId: 0xc25d, srcEndpoint: 2, disableDefaultResponse: true};
    const identity = (device: Zh.Device) => ({
        8: {value: 0, type: Zcl.DataType.UINT16},
        9: {value: device.meta.c4Coordinator, type: Zcl.DataType.IEEE_ADDR},
        10: {value: 2, type: Zcl.DataType.UINT8},
    });
    const fromZigbee = [
        {
            cluster: "genPowerCfg",
            type: ["raw"],
            convert: (model, msg, publish, opts, meta) => {
                if (msg.endpoint.ID !== 0xc5 || !Buffer.isBuffer(msg.data)) return;
                const [, verb, command, arg] = msg.data.toString("latin1").trim().split(/\s+/);
                if (verb !== "sa") return;
                const n = Number.parseInt(arg, 16);
                if (sr260Gestures[command] && sr260Keys[n]) return {action: `${sr260Keys[n]}_${sr260Gestures[command]}`};
                if (command === "c4.zr.mot") return {action: "wake"};
                if (command === "c4.zr.bl" && n <= 100) return {battery: n};
            },
        } satisfies Fz.Converter<"genPowerCfg", undefined, ["raw"]>,
        {
            cluster: "genPowerCfg",
            type: ["attributeReport"],
            convert: (model, msg, publish, opts, meta) => {
                if (msg.endpoint.ID === 2 && (msg.data as KeyValueAny)[7] !== undefined) {
                    msg.endpoint.report("genPowerCfg", identity(meta.device), options).catch(() => {});
                }
            },
        } satisfies Fz.Converter<"genPowerCfg", undefined, ["attributeReport"]>,
    ];
    return {
        fromZigbee,
        exposes: [e.battery(), e.action([...sr260Keys.flatMap((k) => Object.values(sr260Gestures).map((g) => `${k}_${g}`)), "wake"])],
        configure: [
            (device, coordinatorEndpoint) => {
                device.meta.c4Coordinator = coordinatorEndpoint.deviceIeeeAddress;
                device.save();
            },
        ],
        onEvent: [
            (event) => {
                if (event.type !== "start") return;
                const {device} = event.data;
                device.customReadResponse = (frame, endpoint) => {
                    if (endpoint.ID !== 2 || !frame.isCluster("genPowerCfg")) return false;
                    // Only 8-10 are the identity; anything else it reads (0x000C, 0x0001) must come back unsupported,
                    // answering those with the identity makes it rejoin over and over.
                    const id: KeyValueAny = identity(device);
                    const records: KeyValueAny = {};
                    for (const {attrId} of frame.payload as {attrId: number}[]) {
                        records[attrId] = id[attrId] ?? {value: undefined, type: Zcl.DataType.NO_DATA};
                    }
                    endpoint.readResponse("genPowerCfg", frame.header.transactionSequenceNumber, records, options).catch(() => {});
                    return true;
                };
            },
        ],
        isModernExtend: true,
    };
};

const NS = "zhc:control4";

// Read arbitrary cluster attributes through a loosened Endpoint.read signature
// (the typed API is keyed to known attribute names; the diagnostic converters
// exist precisely to poke at anything).
async function readLoose(ep: Zh.Endpoint, cluster: string | number, attrs: (string | number)[]): Promise<KeyValue> {
    const read = ep.read as unknown as (c: string | number, a: (string | number)[], o?: {timeout?: number}) => Promise<KeyValue | undefined>;
    return (await read.call(ep, cluster, attrs, {timeout: 10000})) ?? {};
}

// On/off-only models (by reported identity) get a light without brightness;
// everything else, including devices whose identity isn't known yet, dims.
function c4Light(): ModernExtend {
    // No effect or power-on behavior selects: no Control4 device has
    // reported a power-on behavior, and the trigger effect isn't known to
    // do anything on them.
    const light = m.light({configureReporting: false, effect: false, powerOnBehavior: false});
    const [dimmable, ...rest] = light.exposes as Expose[];
    const onOff = e.light();
    return {
        ...light,
        exposes: [(device) => [!isDummyDevice(device) && c4.C4_ONOFF_MODELS.includes(device.modelID) ? onOff : dimmable, ...rest]],
    };
}

// C4 responses and telemetry arrive as raw ASCII from endpoint 197, profile
// 0xC25C, cluster 1 (which ZCL resolves to genPowerCfg), so herdsman fires a
// "raw" event captured here.
// `heal` runs the device-type self-heal (probe campaign and passive evidence);
// `legacyDialect` accepts the pre-dmx `c4.dm.*` frames. Devices whose type is
// fixed by their model, like the C4-V-ROSW120 outlet, turn both off: they must
// never be retyped, and their firmware answers some `c4.dm.*` commands, so an
// unsolicited legacy frame from one must not be read as a paddle or load level.
const makeFzControl4Response = (opts: {heal: boolean; legacyDialect: boolean}) =>
    ({
        cluster: "genPowerCfg",
        type: ["raw"],
        convert: (model, msg, publish, options, meta) => {
            let text: string;
            try {
                text = Buffer.from(msg.data).toString("ascii").trim();
            } catch {
                return; // Not ASCII data: ignore
            }
            if (!text) return;

            const epId = msg.endpoint?.ID ?? "?";
            logger.debug(`Received EP ${epId}: ${c4.c4LogText(text)}`, NS);

            const respSeq = c4.parseResponseSeq(text);
            if (respSeq && c4.resolveC4PendingQuery(respSeq, text, msg.device?.ieeeAddr)) {
                logger.debug(`Resolved pending query seq ${respSeq}`, NS);
            }

            const result: KeyValue = {c4_response: text, c4_response_ep: epId};

            if (!opts.legacyDialect && LEGACY_DM_FRAME.test(text)) return result;

            let currentType = (meta.state?.c4_device_type as string | undefined) ?? (msg.device?.meta.c4_device_type as string | undefined);

            // A known model fixes the type: bring a stale stored or published
            // type back to it before anything else looks at the type.
            if (opts.heal) {
                const modelState = c4.applyC4ModelType(msg.device, meta.state);
                if (modelState) {
                    Object.assign(result, modelState);
                    currentType = modelState.c4_device_type as string;
                }
            }

            // Arm the self-heal campaign on the first message from an assumed
            // keypad (idempotent; no-op for load types and confirmed keypads).
            if (opts.heal) c4.scheduleC4ProbeCampaign(msg.device, currentType, publish);

            // Passive self-heal: any dim answer is authoritative load evidence.
            const dimAnswerCode = c4.parseDimResponse(text);
            if (opts.heal && dimAnswerCode) {
                const healState = c4.applyC4Heal(msg.device, currentType, {dimCode: dimAnswerCode});
                if (healState) Object.assign(result, healState);
            }

            const event = c4.parseButtonEvent(text);
            if (event) {
                result.action = event.action;
                logger.debug(`${c4.c4DeviceLabel(msg.device)} ${event.type}: ${event.action}`, NS);

                // Passive self-heal: a load paddle half only exists on
                // load-bearing hardware.
                if (opts.heal && event.paddle) {
                    const healState = c4.applyC4Heal(msg.device, currentType, {paddle: true, legacy: LEGACY_DM_FRAME.test(text)});
                    if (healState) Object.assign(result, healState);
                }

                // Firmware executes load behaviors (toggle/on/off) locally on
                // press. Never mirror them with a genOnOff command from here: the
                // cached button_N_behavior is read back from firmware, so a
                // converter-side command can only duplicate what firmware already
                // did, double-toggling the load and feeding back through the
                // resulting broadcasts (bharat/homeassistant-control4-dimmers#205).

                // Button and paddle presses can change the load without reporting
                // state on their own, so schedule a debounced load read.
                c4.scheduleC4StateRead(msg.device, meta.state?.c4_device_type as string | undefined);

                return result;
            }

            const loadStatus = c4.parseLoadStatus(text, msg.device?.ieeeAddr);
            if (loadStatus) {
                logger.debug(`${c4.c4DeviceLabel(msg.device)} Load level ${loadStatus.level}%`, NS);

                // Passive self-heal: ls telemetry proves the device drives a load.
                if (opts.heal) {
                    const healState = c4.applyC4Heal(msg.device, currentType, {ls: true, legacy: LEGACY_DM_FRAME.test(text)});
                    if (healState) Object.assign(result, healState);
                }

                // Mute the raw c4_response for ls telemetry: the debounced publish
                // below carries the level, and echoing both would double MQTT
                // volume during a dim ramp.
                delete result.c4_response;
                delete result.c4_response_ep;

                c4.scheduleC4LoadStatePublish(msg.device, loadStatus.level, publish, c4.parseLoadTelemetry(text));
                return result;
            }

            // Ambient light: a push, or the reply to a "c4.dmx.amb 00" read
            // sent through c4_query. The raw frame stays in c4_response.
            // No expose on purpose: the integration reads this key, and an
            // expose would make HA's MQTT discovery add a duplicate sensor.
            const ambientLight =
                c4.parseAmbientPush(text) ?? (respSeq && c4.takeC4AmbientRead(msg.device?.ieeeAddr, respSeq) ? c4.parseAmbientReadReply(text) : null);
            if (ambientLight !== null) result.ambient_light = ambientLight;

            return result;
        },
    }) satisfies Fz.Converter<"genPowerCfg", undefined, ["raw"]>;

const LEGACY_DM_FRAME = /\bsa c4\.dm\./;
const fzControl4Response = makeFzControl4Response({heal: true, legacyDialect: true});
const fzRosResponse = makeFzControl4Response({heal: false, legacyDialect: false});

// Model and firmware arrive on the identity profile (0xC25D) as standard ZCL
// frames from endpoint 2, cluster 1: an attribute report about once a minute,
// or the answer to readC4Identity. Published only when they change. A model
// that fixes the device type also corrects a stored or published type that
// disagrees with it (a device typed from its dim code before the model was known).
const fzControl4Identity = {
    cluster: "genPowerCfg",
    type: ["attributeReport", "readResponse"],
    convert: (model, msg, publish, options, meta) => {
        if (msg.endpoint?.ID !== c4.C4_IDENTITY_ENDPOINT) return;
        // Current herdsman messages don't carry the APS profile; when one
        // does, anything but the identity profile isn't an identity frame.
        const profile = (msg as {profileId?: unknown}).profileId ?? (msg.meta as {profileId?: unknown} | undefined)?.profileId;
        if (profile !== undefined && profile !== c4.C4_IDENTITY_PROFILE) return;
        const modelID = msg.device.modelID;
        const identityState = c4.applyC4Identity(msg.device, c4.parseC4Identity(msg.data as KeyValue), meta.state);
        const typeState = c4.applyC4ModelType(msg.device, meta.state);
        // The new model can change the exposes (see c4Light).
        if (msg.device.modelID !== modelID) meta.deviceExposesChanged();
        return identityState || typeState ? {...identityState, ...typeState} : undefined;
    },
} satisfies Fz.Converter<"genPowerCfg", undefined, ["attributeReport", "readResponse"]>;

/**
 * Resolve a c4_led LED or mode given by name (an own key of `table`) or as a
 * raw wire code, and return the code, which must be 00-05. Anything else
 * throws, so no text beyond a two-digit code reaches the command.
 */
function c4LedCode(table: Record<string, string>, value: unknown, what: string): string {
    if (typeof value !== "string" && typeof value !== "number") throw new Error(`Invalid ${what}: expected a name or a 2-digit code`);
    const name = String(value);
    const code = Object.hasOwn(table, name) ? table[name] : name;
    if (!/^0[0-5]$/.test(code)) throw new Error(`Invalid ${what} ${c4.c4LogText(name)}: expected one of ${Object.keys(table).join(", ")} or 00-05`);
    return code;
}

/** Normalize and validate a c4_led color, throwing on anything but 6 hex digits. */
function c4LedColor(color: unknown): string {
    const colorHex = typeof color === "string" || typeof color === "number" ? c4.normalizeColorHex(String(color)) : "";
    if (!c4.isValidColorHex(colorHex)) {
        throw new Error(`Invalid color ${c4.c4LogText(String(color))}, expected 6-digit hex RGB like "ff0000"`);
    }
    return colorHex;
}

// Set LED colors, single ({"c4_led": {"led": "top", "color": "ff0000", "mode": "on"}})
// or batch ({"c4_led": {"top_on": "ffffff", "bottom_off": "0000ff", ...}}).
const tzControl4Led = {
    key: ["c4_led"],
    convertSet: async (entity, key, value, meta) => {
        if (!meta.device) throw new Error("c4_led requires a device");
        const val = (value ?? {}) as KeyValue;
        const state: KeyValue = {};

        if (val.top_on !== undefined || val.top_off !== undefined || val.bottom_on !== undefined || val.bottom_off !== undefined) {
            const commands: [string, string, unknown, string][] = [
                ["01", "03", val.top_on, "c4_top_led_on"],
                ["01", "04", val.top_off, "c4_top_led_off"],
                ["04", "03", val.bottom_on, "c4_bottom_led_on"],
                ["04", "04", val.bottom_off, "c4_bottom_led_off"],
            ];

            // Validate every color before sending any, so a bad one leaves the LEDs untouched.
            const valid = commands
                .filter(([, , color]) => color !== undefined)
                .map(([ledId, mode, color, stateKey]) => [ledId, mode, c4LedColor(color), stateKey]);
            for (const [ledId, mode, colorHex, stateKey] of valid) {
                await c4.sendC4(meta.device, `c4.dmx.led ${ledId} ${mode} ${colorHex}`);
                state[stateKey] = colorHex;
            }

            return {state};
        }

        const led = val.led ?? "top";
        const mode = val.mode ?? "on";

        if (!val.color) {
            throw new Error('c4_led requires "color" (6-digit hex RGB) or batch keys (top_on, top_off, etc.)');
        }

        const ledId = c4LedCode(c4.LED_IDS, led, "LED");
        const modeCode = c4LedCode(c4.LED_MODES, mode, "LED mode");
        const colorHex = c4LedColor(val.color);

        await c4.sendC4(meta.device, `c4.dmx.led ${ledId} ${modeCode} ${colorHex}`);
        // Both parts passed c4LedCode: a known name or a 00-05 code.
        state[`c4_led_${String(led)}_${String(mode)}`] = colorHex;

        return {state};
    },
} satisfies Tz.Converter;

// Raw C4 text command; the "0s<seq> " prefix and "\r\n" suffix are auto-added.
const tzControl4Cmd = {
    key: ["c4_cmd"],
    convertSet: async (entity, key, value, meta) => {
        if (!meta.device) throw new Error("c4_cmd requires a device");
        if (typeof value !== "string") {
            throw new Error('c4_cmd expects a string, e.g. "c4.dmx.led 01 03 ff0000"');
        }

        const sent = await c4.sendC4(meta.device, value);

        // Keep Z2M's cached dimming table right whichever way a write arrives.
        const dimmingParam = c4.parseDimmingWriteParam(value);
        if (dimmingParam) {
            const readBack = await c4.readDimmingParam(meta.device, dimmingParam);
            // No reply: leave the cached value alone rather than publish an empty state.
            if (Object.keys(readBack).length > 0) meta.publish(readBack);
        }

        return {state: {c4_last_cmd: sent}};
    },
} satisfies Tz.Converter;

// Like c4_cmd but with the "0g" (GET) prefix; the response arrives
// asynchronously from EP 197 and is published as c4_response.
const tzControl4Query = {
    key: ["c4_query"],
    convertSet: async (entity, key, value, meta) => {
        if (!meta.device) throw new Error("c4_query requires a device");
        if (typeof value !== "string") {
            throw new Error('c4_query expects a string, e.g. "c4.dmx.amb 01"');
        }

        const sent = await c4.queryC4(meta.device, value);
        logger.debug(`Query sent: ${c4.c4LogText(sent)}`, NS);
        return {state: {c4_last_query: sent}};
    },
} satisfies Tz.Converter;

/** Most attributes one zcl_read may ask for; a failed batch falls back to one read (10 s timeout) each. */
const ZCL_READ_MAX_ATTRIBUTES = 32;

// Read arbitrary ZCL attributes for device interrogation; results are
// published as probe_result.
const tzControl4ZclRead = {
    key: ["zcl_read"],
    convertSet: async (entity, key, value, meta) => {
        if (!meta.device) throw new Error("zcl_read requires a device");
        const val = value as KeyValue;
        const epId = (val.endpoint as number | undefined) || 1;
        const ep = meta.device.getEndpoint(epId);
        if (!ep) throw new Error(`Endpoint ${epId} not found`);

        const cluster = (val.cluster as string | number | undefined) ?? "genBasic";
        let attributes = val.attributes as (string | number)[] | undefined;

        if (!attributes && (cluster === "genBasic" || cluster === 0)) {
            attributes = [...c4.GENBASIC_ATTRS];
        }

        if (!Array.isArray(attributes) || attributes.length === 0) {
            throw new Error('zcl_read requires "attributes" array (or use cluster "genBasic" for defaults)');
        }
        if (attributes.length > ZCL_READ_MAX_ATTRIBUTES) {
            throw new Error(`zcl_read reads at most ${ZCL_READ_MAX_ATTRIBUTES} attributes, got ${attributes.length}`);
        }
        if (!attributes.every((attr) => typeof attr === "string" || typeof attr === "number")) {
            throw new Error("zcl_read attributes must be names or numeric ids");
        }

        logger.info(`Reading EP ${epId} cluster ${cluster}: ${JSON.stringify(attributes)}`, NS);

        try {
            const result = await readLoose(ep, cluster, attributes);
            logger.info(`Result: ${JSON.stringify(result)}`, NS);
            return {state: {probe_result: {cluster: String(cluster), endpoint: epId, attributes: result}}};
        } catch (batchErr) {
            logger.info(`Batch read failed (${(batchErr as Error).message}), trying one-by-one...`, NS);
            const result: KeyValue = {};
            for (const attr of attributes) {
                try {
                    Object.assign(result, await readLoose(ep, cluster, [attr]));
                } catch (err) {
                    result[attr] = `<error: ${(err as Error).message}>`;
                }
            }
            return {state: {probe_result: {cluster: String(cluster), endpoint: epId, attributes: result, note: "read one-by-one (batch failed)"}}};
        }
    },
} satisfies Tz.Converter;

// Dump all endpoints (profile/deviceID/cluster lists) plus genBasic
// attributes from endpoint 1 in one shot.
const tzControl4Probe = {
    key: ["c4_probe"],
    convertSet: async (entity, key, value, meta) => {
        const device = meta.device;
        if (!device) throw new Error("c4_probe requires a device");
        const result: KeyValue = {timestamp: new Date().toISOString()};

        result.device = {
            ieeeAddr: device.ieeeAddr,
            networkAddress: device.networkAddress,
            manufacturerID: device.manufacturerID,
            manufacturerName: device.manufacturerName,
            modelID: device.modelID,
            type: device.type,
        };

        const endpointsInfo: KeyValue = {};
        for (const ep of device.endpoints) {
            endpointsInfo[ep.ID] = {
                profileID: ep.profileID != null ? `0x${ep.profileID.toString(16).padStart(4, "0")}` : null,
                deviceID: ep.deviceID != null ? `0x${ep.deviceID.toString(16).padStart(4, "0")}` : null,
                inputClusters: ep.inputClusters || [],
                outputClusters: ep.outputClusters || [],
            };
        }
        result.endpoints = endpointsInfo;

        const ep1 = device.getEndpoint(1);
        if (ep1) {
            const genBasic: KeyValue = {};
            for (const attr of c4.GENBASIC_ATTRS) {
                try {
                    Object.assign(genBasic, await readLoose(ep1, "genBasic", [attr]));
                } catch {
                    genBasic[attr] = "<unsupported>";
                }
            }
            result.genBasic = genBasic;
            logger.info(`genBasic: ${JSON.stringify(genBasic)}`, NS);
        }

        logger.info(`Full probe result: ${JSON.stringify(result)}`, NS);
        return {state: {probe_result: result}};
    },
} satisfies Tz.Converter;

// Runtime detection: probe the device type, then read all firmware-stored
// LED colors into state. Run once after pairing: {"c4_detect": true}.
const tzControl4Detect = {
    key: ["c4_detect"],
    convertSet: async (entity, key, value, meta) => {
        const device = meta.device;
        if (!device) throw new Error("c4_detect requires a device");

        return await c4.withC4InFlightGuard(device, "c4_detect", async () => {
            const {deviceType, dimCode, confidence, model} = await c4.detectDeviceType(device);
            const colorState = await c4.readStoredColors(device, deviceType);

            const state: KeyValue = {
                c4_device_type: deviceType,
                ...colorState,
            };

            // A detect that times out yields an assumed keypad, which the active
            // probe campaign may later confirm or heal.
            device.meta.c4_device_type = deviceType;
            device.meta.c4_type_confidence = confidence;
            device.meta.c4_dim_code = dimCode ?? null;
            device.save();

            state.c4_detect_result = {
                ieee_address: device.ieeeAddr,
                device_type: deviceType,
                confidence,
                dim_code: dimCode ?? null,
                model: model ?? c4.MODEL_NAMES[deviceType] ?? "unknown",
                description: c4.MODEL_DESCRIPTIONS[deviceType] ?? "Unknown Control4 device",
                colors_read: Object.keys(colorState).length,
                ...(model ? {evidence: `reported model ${model}`} : {}),
            };

            logger.info(`Detection complete: ${JSON.stringify(state.c4_detect_result)}`, NS);
            return {state};
        });
    },
} satisfies Tz.Converter;

// Read-back verification for one slot (issue #145): {"c4_verify_slot": N}
// reads slot N's stored config and publishes the observed values together
// with a c4_verified_slot correlation marker in a single payload, which is
// what the control4_dimmers integration awaits. The marker is then
// immediately cleared (null removes it from the Z2M state cache) so later
// unrelated state publishes cannot echo a stale marker into a future verify
// pass and resolve it with stale observed values (the same retained-read
// trap that bit the raw c4_response interface).
const tzControl4VerifySlot = {
    key: ["c4_verify_slot"],
    convertSet: async (entity, key, value, meta) => {
        if (!meta.device) throw new Error("c4_verify_slot requires a device");
        const slotId = typeof value === "number" ? value : Number.parseInt(String(value), 10);
        if (!Number.isInteger(slotId) || slotId < 1 || slotId > c4.BUTTONS.length) {
            throw new Error(`c4_verify_slot expects a slot id 1-${c4.BUTTONS.length}, got "${value}"`);
        }

        const device = meta.device;
        // One read per slot at a time; different slots stay independent.
        await c4.withC4InFlightGuard(device, `c4_verify_slot:${slotId}`, async () => {
            const observed = await c4.readStoredSlotConfig(device, slotId);
            logger.debug(`${c4.c4DeviceLabel(device)} verify slot ${slotId}: ${JSON.stringify(observed)}`, NS);

            // Publish directly (rather than returning state) so the marker clear
            // is guaranteed to follow the verify payload in order.
            meta.publish({...observed, c4_verified_slot: slotId});
            meta.publish({c4_verified_slot: null});
        });
    },
} satisfies Tz.Converter;

// The C4-V-ROSW120 never confirms a command (no default response, no ZCL
// reports), so read the state back to publish what the relay actually did.
// If the read fails, the optimistic state stays until the next button press.
const tzRosOnOff = {
    key: ["state"],
    convertSet: async (entity, key, value, meta) => {
        const result = await tz.on_off.convertSet(entity, key, value, meta);
        try {
            const read = await entity.read("genOnOff", ["onOff"]);
            return {state: {state: read.onOff ? "ON" : "OFF"}};
        } catch {
            return result;
        }
    },
    convertGet: tz.on_off.convertGet,
} satisfies Tz.Converter;

// Read the whole dimming table: {"c4_read_dimming": ""} publishes c4_tv_<param>.
const tzControl4ReadDimming = {
    key: ["c4_read_dimming"],
    convertSet: async (entity, key, value, meta) => {
        if (!meta.device) throw new Error("c4_read_dimming requires a device");
        // Publish directly, as c4_verify_slot does: Z2M doesn't publish state returned from this command.
        const device = meta.device;
        meta.publish(await c4.withC4InFlightGuard(device, "c4_read_dimming", () => c4.readDimmingTable(device)));
    },
} satisfies Tz.Converter;

export const definitions: DefinitionWithExtend[] = [
    {
        zigbeeModel: [
            "C4-Zigbee", // Set by the interview quirk for newly paired devices
            "C4-APD120", // Adaptive phase dimmer 120V
            "C4-DIM", // Standard in-wall dimmer
            "C4-KD120", // Keypad dimmer 120V
            "C4-KD277", // Keypad dimmer 277V
            "C4-FPD120", // Forward phase dimmer 120V
            "C4-KC120277", // Configurable keypad 120V/277V
            "C4-SW120277", // Switch 120V/277V (modelID once its identity is read)
            "LDZ-102", // Legacy dimmer model
        ],
        fingerprint: [{manufacturerID: 43981}],
        model: "C4-Zigbee",
        vendor: "Control4",
        description: "Zigbee dimmer/keypad (C4-APD120, C4-KD120, C4-KC120277)",
        // Shown once the device's reported identity has replaced the placeholder modelID.
        whiteLabel: Object.entries(c4.C4_IDENTITY_MODELS).map(([model, description]) => ({
            model,
            description,
            fingerprint: [{modelID: model}],
        })),
        extend: [c4Light()],
        exposes: [e.action([...c4.ACTION_VALUES])],
        fromZigbee: [fzControl4Response, fzControl4Identity],
        toZigbee: [
            tzControl4Led,
            tzControl4Cmd,
            tzControl4Query,
            tzControl4ZclRead,
            tzControl4Probe,
            tzControl4Detect,
            tzControl4VerifySlot,
            tzControl4ReadDimming,
        ],
        meta: {
            disableDefaultResponse: true,
            // Z2M offers every light without color as "brightness", so turn
            // the slider off for on/off-only models.
            overrideHaDiscoveryPayload: (payload: KeyValueAny) => {
                if (payload.supported_color_modes && c4.C4_ONOFF_MODELS.includes(payload.device?.model_id)) {
                    payload.brightness = false;
                    delete payload.brightness_scale;
                    payload.supported_color_modes = ["onoff"];
                }
            },
        },
        // Arm the self-heal probe campaign for quiet assumed-keypads at
        // startup (the light() extend adds no onEvent), and drop the device's
        // timers and campaign on "stop", which Zigbee2MQTT sends when the
        // device leaves the network or is removed.
        onEvent: (event) => {
            if (event.type === "stop") {
                c4.clearC4DeviceState(event.data.ieeeAddr);
                return;
            }
            if (event.type !== "start") return;
            c4.c4ArmProbeOnStart(event.data.device, event.data.state);
        },
        configure: async (device, coordinatorEndpoint) => {
            const endpoint = device.getEndpoint(1);
            if (!endpoint) return;

            // No coordinator endpoint registration is needed for the C4 text
            // protocol; reception is gated by the profile whitelist alone.
            try {
                await endpoint.bind("genOnOff", coordinatorEndpoint);
                await endpoint.bind("genLevelCtrl", coordinatorEndpoint);
            } catch (err) {
                logger.info(`Cluster binding failed (may be normal for keypads): ${(err as Error).message}`, NS);
            }

            // Read the identity first: a known model decides the device type
            // below. The answer also flows through fzControl4Identity, which
            // publishes it; storing it here as well doesn't wait on that.
            try {
                const identity = await c4.readC4Identity(device);
                c4.applyC4Identity(device, identity, undefined);
                logger.info(`Identity: ${c4.c4LogText(identity.model ?? "?")} firmware ${c4.c4LogText(identity.firmware ?? "?")}`, NS);
            } catch (err) {
                logger.info(`Identity read failed (the periodic report will fill it in): ${(err as Error).message}`, NS);
            }

            try {
                const {deviceType, dimCode, confidence, model} = await c4.detectDeviceType(device);
                device.meta.c4_device_type = deviceType;
                device.meta.c4_type_confidence = confidence;
                device.meta.c4_dim_code = dimCode ?? null;
                device.save();
                logger.info(
                    `Auto-detected device type: ${deviceType} (${model ?? c4.MODEL_NAMES[deviceType] ?? "unknown"}, confidence: ${confidence})`,
                    NS,
                );
            } catch (err) {
                logger.warning(`Auto-detection failed: ${(err as Error).message}`, NS);
                logger.warning(`Run {"c4_detect": true} to detect device type and read LED colors.`, NS);
            }

            logger.info(`Device ${device.ieeeAddr} configured.`, NS);
        },
    },
    {
        // Switches its load through genOnOff on endpoint 1 even though it
        // doesn't list the cluster. It never sends ZCL reports or a default
        // response and refuses binds, so there's nothing to configure. Its
        // button does speak the C4 text protocol on endpoint 197: a press
        // sends c4.dmx.bp/sc/cc 00 (button_1_* actions) plus c4.dmx.tc with
        // the new level, and the press schedules the same genOnOff read the
        // dimmers use, so the state follows the physical button without
        // polling (bharat/zigbee2mqtt-control4#2).
        zigbeeModel: ["c4:control4_light:C4-V-ROSW120"],
        model: "C4-V-ROSW120",
        vendor: "Control4",
        description: "Outlet",
        extend: [
            {
                exposes: [e.switch(), e.action(c4.ACTION_VALUES.filter((action) => action.startsWith("button_1_")))],
                fromZigbee: [fz.on_off, fzRosResponse],
                toZigbee: [tzRosOnOff, tzControl4Cmd, tzControl4Query],
                isModernExtend: true,
            },
        ],
        meta: {disableDefaultResponse: true},
        // Drop the debounced read and load timers when the outlet leaves or is removed.
        onEvent: (event) => {
            if (event.type === "stop") c4.clearC4DeviceState(event.data.ieeeAddr);
        },
    },
    {
        zigbeeModel: ["C4-VB-FTW-A19"],
        model: "VB-FTW-A19",
        vendor: "Control4",
        description: "Vibrant tunable white A19 lamp",
        extend: [m.identify(), vibrantLight({colorTemp: {range: [153, 555]}})],
        ota: true,
    },
    {
        zigbeeModel: ["C4-VB-RGBTW-A19"],
        model: "VB-RGBTW-A19",
        vendor: "Control4",
        description: "Vibrant RGB tunable white A19 lamp",
        extend: [m.identify(), vibrantLight({colorTemp: {range: [153, 555]}, color: {modes: ["xy"]}})],
        ota: true,
    },
    {
        // Keep this after the C4-Zigbee dimmer/keypad entry. The SR260 also joins as modelID C4-Zigbee
        // with manufacturer 43981, so both fingerprints match it at the same priority. The models
        // index lists later definitions first, so the later one wins. Wall devices are routers, so
        // only the dimmer/keypad fingerprint matches them.
        // No genBasic: zigbee-herdsman's Control4 interview quirk sets the modelID
        fingerprint: [{modelID: "C4-Zigbee", type: "EndDevice"}],
        model: "C4-SR260",
        vendor: "Control4",
        description: "System remote",
        extend: [sr260()],
    },
];
