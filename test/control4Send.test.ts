/**
 * How Control4 command text leaves the converter: through Endpoint.zclCommand,
 * with arguments chosen so the bytes on the air are exactly the text, as they
 * were when the text went out as a raw APS payload (Endpoint.sendRaw in the
 * herdsman fork).
 */

import {beforeEach, describe, expect, it, vi} from "vitest";
import {Zcl} from "zigbee-herdsman";
import {C4_CLUSTER, C4_MIB_PROFILE, queryC4, resetSeqCounter, sendC4, sendC4Raw} from "../src/lib/control4";
import type {Zh} from "../src/lib/types";
import {type C4ZclCommandOptions, c4WireBytes} from "./control4Wire";

interface C4TextCommand {
    // biome-ignore lint/style/useNamingConvention: mirrors the herdsman command field name
    ID: number;
    name: string;
}

type ZclCommandArgs = [cluster: number, command: C4TextCommand, payload: {data: Buffer}, options: C4ZclCommandOptions];

function makeDevice(hasEndpoint = true) {
    const zclCommand = vi.fn(async (..._args: ZclCommandArgs): Promise<void> => {});
    const device = {ieeeAddr: "0x5D01", getEndpoint: vi.fn((id: number) => (hasEndpoint && id === 1 ? {ID: 1, zclCommand} : undefined))};
    return {device: device as unknown as Zh.Device, zclCommand};
}

/** What Endpoint.sendRaw was handed for the same text: the bare ASCII bytes. */
const oldSendRawPayload = (text: string) => Buffer.from(text, "ascii");

describe("Control4 command text over zclCommand", () => {
    beforeEach(() => {
        resetSeqCounter(0x1a2a);
    });

    it("sends a set command with the exact zclCommand arguments", async () => {
        const {device, zclCommand} = makeDevice();
        const text = "0s1a2b c4.dmx.led 01 03 ff0000\r\n";

        await expect(sendC4Raw(device, text)).resolves.toBe("0s1a2b c4.dmx.led 01 03 ff0000");

        expect(device.getEndpoint).toHaveBeenCalledWith(1);
        expect(zclCommand).toHaveBeenCalledTimes(1);
        const [cluster, command, payload, options] = zclCommand.mock.calls[0];
        expect(cluster).toBe(C4_CLUSTER);
        expect(cluster).toBe(1);
        // "1", the first hex digit of the sequence, sits where ZCL has its command ID
        expect(command.ID).toBe(0x31);
        expect(command.name).toBe("c4Text");
        expect(payload).toStrictEqual({data: Buffer.from("a2b c4.dmx.led 01 03 ff0000\r\n", "ascii")});
        expect(options).toStrictEqual({
            profileId: C4_MIB_PROFILE,
            timeout: 10000,
            sendPolicy: "immediate",
            // "s"
            transactionSequenceNumber: 0x73,
            reservedBits: 1,
            disableDefaultResponse: true,
            disableResponse: true,
        });
        expect(options.profileId).toBe(0xc25c);
        expect(zclCommand.mock.calls[0]).toHaveLength(4);
    });

    it.each([
        ["an LED write", "0s1a2b c4.dmx.led 01 03 ff0000\r\n"],
        ["an ambient light read", "0g00ff c4.dmx.amb\r\n"],
        ["a read with the highest sequence", "0gffff c4.dmx.btn 02 01\r\n"],
        ["a line without the CRLF terminator", "0s0001 c4.dmx.blc 00"],
    ])("puts the same bytes on the air as sendRaw did for %s", async (_name, text) => {
        const {device, zclCommand} = makeDevice();

        await sendC4Raw(device, text);

        const wire = c4WireBytes(...zclCommand.mock.calls[0]);
        expect(wire.equals(oldSendRawPayload(text))).toBe(true);
        expect(wire.toString("ascii")).toBe(text);
    });

    it("encodes the leading 0 as a global frame with no manufacturer code", async () => {
        const {device, zclCommand} = makeDevice();

        await sendC4Raw(device, "0g1a2b c4.dmx.amb\r\n");

        const header = Zcl.Header.fromBuffer(c4WireBytes(...zclCommand.mock.calls[0]));
        expect(header?.length).toBe(3);
        expect(header?.manufacturerCode).toBeUndefined();
        expect(header?.frameControl).toStrictEqual({
            frameType: Zcl.FrameType.GLOBAL,
            manufacturerSpecific: false,
            direction: Zcl.Direction.CLIENT_TO_SERVER,
            disableDefaultResponse: true,
            reservedBits: 1,
        });
    });

    it("sendC4 and queryC4 frame the body and send it unchanged", async () => {
        const {device, zclCommand} = makeDevice();

        await expect(sendC4(device, "c4.dmx.led 01 03 00ff00")).resolves.toBe("0s1a2b c4.dmx.led 01 03 00ff00");
        await expect(queryC4(device, "c4.dmx.led 01 03")).resolves.toBe("0g1a2c c4.dmx.led 01 03");

        expect(zclCommand).toHaveBeenCalledTimes(2);
        expect(c4WireBytes(...zclCommand.mock.calls[0]).equals(oldSendRawPayload("0s1a2b c4.dmx.led 01 03 00ff00\r\n"))).toBe(true);
        expect(c4WireBytes(...zclCommand.mock.calls[1]).equals(oldSendRawPayload("0g1a2c c4.dmx.led 01 03\r\n"))).toBe(true);
    });

    it("rejects text that is not printable ASCII without sending", async () => {
        const {device, zclCommand} = makeDevice();

        await expect(sendC4Raw(device, "0s0001 c4.dmx.ledĊ0s0002 x\r\n")).rejects.toThrow(/printable ASCII/);
        await expect(sendC4Raw(device, "0s0001 a\r\nb\r\n")).rejects.toThrow(/printable ASCII/);
        expect(zclCommand).not.toHaveBeenCalled();
    });

    it.each(["", "0", "0s", "1s0001 c4.dmx.amb\r\n", "c4.dmx.amb\r\n"])(
        "rejects %j, which has no 0-prefixed header, without sending",
        async (text) => {
            const {device, zclCommand} = makeDevice();

            await expect(sendC4Raw(device, text)).rejects.toThrow(/must start with "0"/);
            expect(zclCommand).not.toHaveBeenCalled();
        },
    );

    it("fails when the device has no endpoint 1", async () => {
        const {device, zclCommand} = makeDevice(false);

        await expect(sendC4Raw(device, "0g0001 c4.dmx.amb\r\n")).rejects.toThrow("Endpoint 1 not found on device");
        expect(zclCommand).not.toHaveBeenCalled();
    });

    it("passes a send failure on to the caller", async () => {
        const {device, zclCommand} = makeDevice();
        zclCommand.mockRejectedValueOnce(new Error("no network route"));

        await expect(sendC4Raw(device, "0g0001 c4.dmx.amb\r\n")).rejects.toThrow("no network route");
    });
});
