import { MM_TO_MIL } from "../graph/types.js";

/** Copper resistivity at 25°C in Ohm*m */
const RHO_CU_25C = 1.724e-8;
/** Copper temperature coefficient of resistance (1/°C) */
const ALPHA_CU = 0.00393;

/**
 * IPC-2221 / IPC-2152 empirical trace current-carrying capacity.
 * I = k * (dT ^ 0.44) * (A_mil2 ^ 0.725)
 * k = 0.048 for external layers, 0.024 for internal layers.
 */
export function ipcTraceMaxCurrentA(
  widthMm: number,
  copperOz: number,
  tempRiseC: number,
  isExternal = true
): number {
  const widthMil = Math.max(0.1, widthMm * MM_TO_MIL);
  const thicknessMil = copperOz * 1.378; // 1 oz = 35 um = 1.378 mil
  const areaMil2 = widthMil * thicknessMil;
  const k = isExternal ? 0.048 : 0.024;
  return k * Math.pow(Math.max(0.1, tempRiseC), 0.44) * Math.pow(areaMil2, 0.725);
}

/**
 * Inverse IPC-2221: estimate steady-state temperature rise (°C) for a given current (A).
 */
export function ipcTraceTempRiseC(
  currentA: number,
  widthMm: number,
  copperOz: number,
  isExternal = true
): number {
  const widthMil = Math.max(0.1, widthMm * MM_TO_MIL);
  const thicknessMil = copperOz * 1.378;
  const areaMil2 = widthMil * thicknessMil;
  const k = isExternal ? 0.048 : 0.024;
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
  const thicknessM = copperOz * 35e-6;
  const widthM = Math.max(1e-6, widthMm * 1e-3);
  const lengthM = Math.max(0, lengthMm * 1e-3);
  const rho = RHO_CU_25C * (1 + ALPHA_CU * (tempC - 25));
  return (rho * lengthM) / (widthM * thicknessM);
}

/**
 * Hammerstad-Jensen / IPC-2141 microstrip characteristic impedance Z0 (Ohm).
 * Valid across W/H from 0.05 to 20.
 */
export function microstripImpedanceOhm(
  widthMm: number,
  dielectricHeightMm: number,
  copperOz: number,
  er: number
): { z0: number; erEff: number } {
  const t = copperOz * 0.035; // mm
  const h = Math.max(0.02, dielectricHeightMm);
  const w = Math.max(0.02, widthMm);
  // Effective width correction for finite copper thickness
  const wEff = w + (t / Math.PI) * Math.log(1 + (4 * Math.E) / ((t / h) * Math.pow(1 / Math.tanh(Math.sqrt(6.517 * (w / h))), 2)));
  const u = wEff / h;

  const erEff =
    (er + 1) / 2 +
    ((er - 1) / 2) * Math.pow(1 + 10 / u, -0.5);

  const f1 = 6 + (2 * Math.PI - 6) * Math.exp(-Math.pow(30.666 / u, 0.7528));
  const z0 = (60 / Math.sqrt(erEff)) * Math.log(f1 / u + Math.sqrt(1 + Math.pow(2 / u, 2)));
  return {
    z0: Math.round(z0 * 100) / 100,
    erEff: Math.round(erEff * 1000) / 1000,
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
