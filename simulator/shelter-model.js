/**
 * simulator/shelter-model.js
 * --------------------------
 * Climate model of one shelter (barn). Values follow a daily cycle and react
 * to the number of cows inside and to the fan:
 *
 *   temperature  ≈ 19.5 °C ± 4 °C (coolest ~02:00, warmest ~14:00, Thai cool season)
 *                + 0.08 °C per cow inside, − 3 °C when the fan is ON,
 *                + a "heat event" offset that the demo scenario can inject
 *   humidity     inverse daily cycle (≈ 49 % at 14:00, 75 % at 02:00)
 *   NH3          from manure: ≈ 4 ppm + 0.6 ppm per cow, fan removes 40 %
 *   CO2          from breathing: ≈ 430 ppm + 45 ppm per cow, fan removes 30 %
 *
 * Each value moves towards its target with a first-order lag (like a real
 * room warming up slowly), so the curves look smooth.
 */
const { localHour } = require('./cow-model');

class ShelterModel {
  constructor({ id, rng }) {
    this.id = id;
    this.rng = rng;
    this.offset = [0, 0, 0.3, -0.3][id] || 0; // each barn is slightly different
    this.tempC = 18;
    this.rhPct = 65;
    this.nh3 = 5;
    this.co2 = 600;
    this.fanOn = false;
    this.heatDelta = 0; // current heat-event offset (°C)
    this.heatTarget = 0; // scenario sets this; heatDelta ramps towards it
    this.nh3Spike = 0; // extra ppm, decays slowly
  }

  step(dtS, tMs, cowsInside) {
    const h = localHour(tMs);
    const daily = Math.cos((2 * Math.PI * (h - 14)) / 24); // +1 at 14:00, −1 at 02:00

    // Heat event ramps at max 1.5 °C per simulated minute.
    const maxRamp = (1.5 * dtS) / 60;
    this.heatDelta += Math.max(-maxRamp, Math.min(maxRamp, this.heatTarget - this.heatDelta));

    const targetT = 19.5 + 4 * daily + this.offset + 0.08 * cowsInside + this.heatDelta - (this.fanOn ? 3 : 0);
    const targetRH = Math.max(20, Math.min(98, 62 - 13 * daily - 1.5 * this.heatDelta));
    const fanFactor = this.fanOn ? 0.6 : 1;
    const targetNH3 = (4 + 0.6 * cowsInside + this.nh3Spike) * fanFactor;
    const targetCO2 = 430 + 45 * cowsInside * (this.fanOn ? 0.7 : 1);

    const lag = (tau) => 1 - Math.exp(-dtS / tau); // first-order response
    this.tempC += (targetT - this.tempC) * lag(180);
    this.rhPct += (targetRH - this.rhPct) * lag(300);
    this.nh3 += (targetNH3 - this.nh3) * lag(240);
    this.co2 += (targetCO2 - this.co2) * lag(240);
    this.nh3Spike *= Math.exp(-dtS / 1800); // spike fades over ~30 min
    this.cowsInside = cowsInside;
  }

  /** A sensor reading with a little measurement noise. */
  reading() {
    const n = (s) => (this.rng() - 0.5) * 2 * s;
    return {
      tempC: this.tempC + n(0.05),
      rhPct: Math.max(0, Math.min(100, this.rhPct + n(0.3))),
      co2Ppm: Math.max(350, this.co2 + n(10)),
      nh3Ppm: Math.max(0, this.nh3 + n(0.2)),
      bleCount: this.cowsInside || 0,
    };
  }
}

module.exports = { ShelterModel };
