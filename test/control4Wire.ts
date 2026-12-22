import {Zcl} from "zigbee-herdsman";

export interface C4ZclCommandOptions {
    profileId?: number;
    timeout?: number;
    sendPolicy?: string;
    transactionSequenceNumber?: number;
    reservedBits?: number;
    disableDefaultResponse?: boolean;
    disableResponse?: boolean;
    manufacturerCode?: number;
}

/**
 * The APS payload herdsman puts on the air for an Endpoint.zclCommand call.
 * Built with herdsman's own frame serializer, the way Endpoint.zclCommand
 * does it (global frame type, client to server), so the Control4 tests see
 * real wire bytes and not a restatement of the converter's own logic.
 */
export function c4WireBytes(cluster: number | string, command: unknown, payload: unknown, options: C4ZclCommandOptions = {}): Buffer {
    return Zcl.Frame.create(
        Zcl.FrameType.GLOBAL,
        Zcl.Direction.CLIENT_TO_SERVER,
        options.disableDefaultResponse ?? true,
        options.manufacturerCode,
        options.transactionSequenceNumber ?? 0,
        command as Parameters<typeof Zcl.Frame.create>[5],
        cluster,
        payload as Parameters<typeof Zcl.Frame.create>[7],
        {},
        options.reservedBits ?? 0,
    ).toBuffer();
}
