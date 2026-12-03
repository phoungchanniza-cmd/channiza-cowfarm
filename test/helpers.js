// Shared helpers for the tests: build realistic signed frames.
const codec = require('../shared/codec');
const { devices, farm } = require('../shared/config');

const collar = devices.collars[16]; // COW-017
const shelterNode = devices.shelter_nodes[0]; // shelter 1
const T0 = Date.parse('2026-12-03T08:00:00Z');

// A point ~6 m from the farm centre (inside the fence), wherever the farm is configured.
const LAT = +(farm.center.lat + 0.0000561).toFixed(7);
const LON = +(farm.center.lon - 0.0000013).toFixed(7);

function collarPayload(over = {}) {
  return {
    measuredAt: Math.floor(T0 / 1000), lat: LAT, lon: LON, shelterId: 0, hdop: 1.2,
    walkMin: 3, lieMin: 0, motionIndex: 142, batteryMv: 3810,
    flags: { fixOk: true, outsideFence: false, fastMode: false, buffered: false, lowBattery: false },
    ...over,
  };
}
function collarFrameB64(fcnt, over = {}, dev = collar) {
  const payload = codec.encodeCollarPayload(collarPayload(over));
  return codec.buildFrame({ devEui: dev.dev_eui, fcnt, fport: codec.FPORT.COLLAR, payload }, dev.key).toString('base64');
}
function shelterFrameB64(fcnt, over = {}) {
  const payload = codec.encodeShelterPayload({
    measuredAt: Math.floor(T0 / 1000), tempC: 24.5, rhPct: 60, co2Ppm: 800, nh3Ppm: 8.5, shelterId: 1,
    flags: { fanOn: false }, bleCount: 5, fwVersion: 3, supplyMv: 12200, uptimeS: 3600, ...over,
  });
  return codec.buildFrame({ devEui: shelterNode.dev_eui, fcnt, fport: codec.FPORT.SHELTER, payload }, shelterNode.key).toString('base64');
}

module.exports = { collar, shelterNode, T0, farm, LAT, LON, collarPayload, collarFrameB64, shelterFrameB64 };
