// Only these provider IDs support 31–45 seconds. Never infer this from a partial name.
export const happyWan45 = ["g7-happywan-flat", "g7-happywan-second", "qz-happywan-second", "nv-happywan", "happywan-01"];

export function validExtendedDuration(model: string, seconds: number) {
    return Number.isInteger(seconds) && seconds <= 45 && happyWan45.includes(model);
}
