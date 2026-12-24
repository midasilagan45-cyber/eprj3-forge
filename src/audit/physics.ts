import { MM_TO_MIL } from "../graph/types.js";

/** Copper resistivity at 25°C in Ohm*m */
const RHO_CU_25C = 1.724e-8;
/** Copper temperature coefficient of resistance (1/°C) */
const ALPHA_CU = 0.00393;

/**
 * Conductor ampacity curve fit.
 *
 * The closed-form relation
 *   I = k * (dT ^ 0.44) * (A_mil2 ^ 0.725)
 * with k = 0.048 (external) / 0.024 (internal) is the legacy curve fit published in
 * IPC-2221 (descended from the 1950s NBS charts, Figure 6-4 of IPC-2221). IPC-2152 (2009)
 * replaced that single curve with chart-based data plus modifiers for board thickness,
 * material, copper weight and plane proximity, and it has no single closed-form equation.
 *
 * IPC-2152 keeps the historical *internal* chart as its most conservative chart, because its
 * values closely approximate a conductor in free air (worst case outside vacuum). The k = 0.024
 * branch is that conservative curve, so this engine evaluates every trace with k = 0.024 and
 * reports the result as a conservative estimate, not as a full IPC-2152 chart evaluation.
 */
export const AMPACITY_K_CONSERVATIVE = 0.024;
export const AMPACITY_K_LEGACY_EXTERNAL = 0.048;

export function ipcTraceMaxCurrentA(
  widthMm: number,
  copperOz: number,
  tempRiseC: number,
  conservative = true
): number {
  const widthMil = Math.max(0.1, widthMm * MM_TO_MIL);
  const thicknessMil = copperOz * 1.378; // 1 oz = 34.8 um = 1.378 mil
  const areaMil2 = widthMil * thicknessMil;
  const k = conservative ? AMPACITY_K_CONSERVATIVE : AMPACITY_K_LEGACY_EXTERNAL;
  return k * Math.pow(Math.max(0.1, tempRiseC), 0.44) * Math.pow(areaMil2, 0.725);
}

/**
 * Inverse curve fit: estimated steady-state temperature rise (deg C) for a given current (A).
 */
export function ipcTraceTempRiseC(
  currentA: number,
  widthMm: number,
  copperOz: number,
  conservative = true
): number {
  const widthMil = Math.max(0.1, widthMm * MM_TO_MIL);
  const thicknessMil = copperOz * 1.378;
  const areaMil2 = widthMil * thicknessMil;
  const k = conservative ? AMPACITY_K_CONSERVATIVE : AMPACITY_K_LEGACY_EXTERNAL;
  const denom = k * Math.pow(areaMil2, 0.725);
  if (denom <= 0) return 999;
  return Math.pow(Math.max(0, currentA) / denom, 1 / 0.44);
}

/**
 * DC resistance of a copper trace segment (Ohm) at given temperature.
 */
export function traceDcResistanceOhm(
  lengthMm: number,
  widthMm: number,
  copperOz: number,
  tempC = 45
): number {
  const thicknessM = copperOz * 34.8e-6;
  const widthM = Math.max(1e-6, widthMm * 1e-3);
  const lengthM = Math.max(0, lengthMm * 1e-3);
  const rho = RHO_CU_25C * (1 + ALPHA_CU * (tempC - 25));
  return (rho * lengthM) / (widthM * thicknessM);
}

export interface MicrostripResult {
  z0: number;
  erEff: number;
  /** Effective permittivity corrected for finite strip thickness (propagation delay, not Z0) */
  erEffThicknessCorrected: number;
}

/**
 * Hammerstad & Jensen (1980) microstrip model, "Accurate Models for Microstrip
 * Computer-Aided Design", IEEE MTT-S. Includes the finite-thickness width corrections
 * (separate u1 for the strip in air and ur for the strip on the dielectric) and the
 * a(u) * b(er) effective-permittivity exponent.
 * Reference values: W=0.20mm, h=0.10mm, t=18um, er=3.48 -> 51.5 Ohm;
 * W=0.28mm, h=0.18mm, t=35um, er=4.1 -> 55.0 Ohm.
 * Quasi-static single-ended model without solder-mask correction.
 */
export function microstripImpedanceOhm(
  widthMm: number,
  dielectricHeightMm: number,
  copperOz: number,
  er: number
): MicrostripResult {
  const t = Math.max(1e-4, copperOz * 0.0348); // mm, 1 oz finished copper = 34.8 um
  const h = Math.max(0.01, dielectricHeightMm);
  const w = Math.max(0.005, widthMm);
  const u = w / h;
  const th = t / h;

  const coth = 1 / Math.tanh(Math.sqrt(6.517 * u));
  const deltaU1 = (th / Math.PI) * Math.log(1 + (4 * Math.E) / (th * coth * coth));
  const deltaUr = 0.5 * deltaU1 * (1 + 1 / Math.cosh(Math.sqrt(Math.max(0, er - 1))));
  const u1 = u + deltaU1;
  const ur = u + deltaUr;

  const a =
    1 +
    Math.log((Math.pow(ur, 4) + Math.pow(ur / 52, 2)) / (Math.pow(ur, 4) + 0.432)) / 49 +
    Math.log(1 + Math.pow(ur / 18.1, 3)) / 18.7;
  const b = 0.564 * Math.pow((er - 0.9) / (er + 3), 0.053);
  const erEff = (er + 1) / 2 + ((er - 1) / 2) * Math.pow(1 + 10 / ur, -a * b);

  const zAir = (x: number): number => {
    const f = 6 + (2 * Math.PI - 6) * Math.exp(-Math.pow(30.666 / x, 0.7528));
    return 60 * Math.log(f / x + Math.sqrt(1 + Math.pow(2 / x, 2)));
  };
  const zAirUr = zAir(ur);
  const zAirU1 = zAir(u1);
  const z0 = zAirUr / Math.sqrt(erEff);
  const erEffT = erEff * Math.pow(zAirU1 / zAirUr, 2);
  return {
    z0: Math.round(z0 * 100) / 100,
    erEff: Math.round(erEff * 1000) / 1000,
    erEffThicknessCorrected: Math.round(erEffT * 1000) / 1000,
  };
}

/**
 * Infer nominal operating current (A) for a power net by naming convention when not annotated.
 */
export function inferPowerNetCurrentA(netName: string): number {
  const upper = netName.toUpperCase();
  if (/VBAT|VBUS|12V|24V|MOTOR|PWR_IN|VIN/.test(upper)) return 2.0;
  if (/5V|VSYS/.test(upper)) return 1.5;
  if (/3V3|3.3V|VCC|VDD/.test(upper)) return 0.8;
  if (/1V8|1V2|VCORE/.test(upper)) return 0.5;
  return 1.0;
}

/**
 * Infer target impedance for high-speed nets by naming convention.
 */
export function inferHighSpeedTargetOhm(netName: string): number | null {
  const upper = netName.toUpperCase();
  if (/USB.*D[PM]|USB_D[+-]|DP|DM/.test(upper)) return 45; // 90 Ohm diff -> ~45 Ohm single-ended odd-mode
  if (/ETH|MDIO|RMII|RGMII|HDMI|PCIE|MIPI|LVDS|CAN_[HL]/.test(upper)) return 50;
  if (/RF|ANT|50R|CLK|SCK|SCLK|MCLK|DDR|DQd|DQS/.test(upper)) return 50;
  return null;
}
