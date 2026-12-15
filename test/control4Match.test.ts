/**
 * Which definition a Control4 device resolves to. The SR260 remote and the
 * wall dimmers/keypads all join as modelID "C4-Zigbee" with manufacturer
 * 43981 (0xABCD), so the remote has to win on its EndDevice fingerprint
 * while everything else keeps the dimmer/keypad definition.
 */

import {describe, expect, it} from "vitest";
import {findByDevice} from "../src/index";
import {mockDevice} from "./utils";

describe("Control4 definition matching", () => {
    it("matches the SR260 remote to its own definition", async () => {
        const device = mockDevice(
            {
                modelID: "C4-Zigbee",
                manufacturerID: 0xabcd,
                endpoints: [
                    {ID: 1, inputClusters: ["genPowerCfg", "genBasic"]},
                    {ID: 2, inputClusters: []},
                    {ID: 0xc5, inputClusters: []},
                ],
            },
            "EndDevice",
        );
        const definition = await findByDevice(device);
        expect(definition?.model).toBe("C4-SR260");
        expect(definition?.vendor).toBe("Control4");
    });

    it("keeps a newly paired wall dimmer on the dimmer/keypad definition", async () => {
        const device = mockDevice(
            {
                modelID: "C4-Zigbee",
                manufacturerID: 0xabcd,
                endpoints: [
                    {ID: 1, inputClusters: ["genBasic", "genOnOff", "genLevelCtrl"]},
                    {ID: 0xc5, inputClusters: []},
                ],
            },
            "Router",
        );
        const definition = await findByDevice(device);
        expect(definition?.model).toBe("C4-Zigbee");
        expect(definition?.vendor).toBe("Control4");
    });

    it("keeps a wall keypad with its reported model on the dimmer/keypad definition", async () => {
        const device = mockDevice(
            {
                modelID: "C4-KD120",
                manufacturerID: 0xabcd,
                endpoints: [
                    {ID: 1, inputClusters: ["genBasic", "genOnOff", "genLevelCtrl"]},
                    {ID: 0xc5, inputClusters: []},
                ],
            },
            "Router",
        );
        const definition = await findByDevice(device);
        expect(definition?.model).toBe("C4-KD120");
        expect(definition?.description).not.toBe("System remote");
    });
});
