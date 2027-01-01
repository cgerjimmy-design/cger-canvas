import { sha256Hex } from "@infinite-canvas/shared/utils/crypto-hash";

import { listBatches, sameSpec } from "./production-cost-server";

export type BudgetSpec = {
    model: string;
    billing?: string;
    seconds: number;
    resolution: string;
    ratio?: string;
    images?: number;
    videos?: number;
    audios?: number;
    start_image?: boolean;
    end_image?: boolean;
    generate_audio?: boolean;
    audio?: boolean;
};
export type Reservation = {
    reservationId: string;
    itemId: string;
    token: string;
    amountMilli: number;
    expiresAt: number;
    spec: BudgetSpec;
};
const hash = (value: string) => sha256Hex(new TextEncoder().encode(value));
const prefix = "cger-video-reservation:";
const marker = (projectId: string, nodeId: string) => prefix + hash(JSON.stringify([projectId, nodeId]));
const memory = new Map<string, Reservation>();
const invalid = () => new Error("CGER_RESERVATION_INVALID");
const listeners = new Set<() => void>();
let revision = 0;

export function subscribeReservations(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
export const reservationRevision = () => revision;
function notify() {
    revision++;
    listeners.forEach(listener => listener());
}
if (typeof window !== "undefined") {
    window.addEventListener("storage", event => {
        if (!event.key || event.key.startsWith(prefix)) notify();
    });
}

export function getReservation(projectId: string, nodeId: string, key: string): Reservation | undefined {
    const slot = marker(projectId, nodeId);
    let stored: string | null;
    try {
        stored = localStorage.getItem(slot);
    } catch {
        throw invalid();
    }
    if (stored === null) {
        memory.delete(slot);
        return;
    }
    const value = memory.get(slot);
    if (!value || !key?.trim() || stored !== hash(key.trim()) + ":" + value.itemId ||
        !Number.isSafeInteger(value.expiresAt) || Date.now() >= value.expiresAt) throw invalid();
    return { ...value, spec: { ...value.spec } };
}

// A durable digest blocks ordinary submission after reload. Only an explicit list lookup can restore the token.
export function bindReservation(projectId: string, nodeId: string, key: string, value: Omit<Reservation, "itemId">) {
    link(projectId, nodeId, key, value, false);
}

function link(projectId: string, nodeId: string, key: string, value: Omit<Reservation, "itemId">, checked: boolean) {
    const slot = marker(projectId, nodeId);
    const itemId = hash(value.token);
    const stored = hash(key.trim()) + ":" + itemId;
    const previous = localStorage.getItem(slot);
    const recoverable = checked && (previous === "blocked:" + stored || previous === "blocked:" + itemId);
    if (!key.trim() || !value.token || Date.now() >= value.expiresAt || (previous !== null && previous !== stored && !recoverable)) throw invalid();
    for (let i = 0; i < localStorage.length; i++) {
        const other = localStorage.key(i);
        if (other?.startsWith(prefix) && other !== slot && localStorage.getItem(other)?.endsWith(":" + itemId)) throw invalid();
    }
    localStorage.setItem(slot, stored);
    memory.set(slot, { ...value, itemId, spec: { ...value.spec } });
    notify();
}

export async function restoreReservation(projectId: string, nodeId: string, key: string, value: Omit<Reservation, "itemId">,
    signal: AbortSignal, valid: () => boolean) {
    const { budgets } = await listBatches(key, signal);
    const batch = budgets.find(row => row.id === value.reservationId);
    const item = batch?.items.find(row => row.token === value.token);
    if (signal.aborted || !valid() || !batch || batch.state !== "active" || batch.expiresAt <= Date.now() ||
        !item || item.job || item.units !== value.amountMilli || !sameSpec(item.spec, value.spec)) throw invalid();
    link(projectId, nodeId, key, { ...value, expiresAt: Math.min(value.expiresAt, batch.expiresAt) }, true);
}

export async function verifyReservation(projectId: string, nodeId: string, key: string, token: string, signal: AbortSignal): Promise<void> {
    const value = getReservation(projectId, nodeId, key);
    if (!value || value.token !== token) throw invalid();
    try {
        const { budgets } = await listBatches(key, signal);
        const batch = budgets.find(row => row.id === value.reservationId);
        const item = batch?.items.find(row => row.token === token);
        if (signal.aborted || !batch || batch.state !== "active" || batch.expiresAt <= Date.now() ||
            !item || item.job || item.units !== value.amountMilli || !sameSpec(item.spec, value.spec) ||
            getReservation(projectId, nodeId, key)?.token !== token) throw invalid();
    } catch {
        if (memory.get(marker(projectId, nodeId))?.token === token) {
            memory.delete(marker(projectId, nodeId));
            notify();
        }
        throw invalid();
    }
}

export function invalidateReservation(projectId: string, nodeId: string, token: string) {
    const slot = marker(projectId, nodeId);
    if (memory.get(slot)?.token !== token || !localStorage.getItem(slot)?.endsWith(":" + hash(token))) throw invalid();
    localStorage.setItem(slot, "blocked:" + localStorage.getItem(slot));
    memory.delete(slot);
    notify();
}

export function blockBatch(id: string, tokens?: string[]) {
    for (const [slot, value] of memory) {
        if (value.reservationId !== id || (tokens && !tokens.includes(value.token))) continue;
        if (localStorage.getItem(slot)?.endsWith(":" + value.itemId)) localStorage.setItem(slot, "blocked:" + localStorage.getItem(slot));
        memory.delete(slot);
    }
    notify();
}

export function unlinkReservation(projectId: string, nodeId: string) {
    const slot = marker(projectId, nodeId);
    localStorage.removeItem(slot);
    memory.delete(slot);
    notify();
}

export function reservationStatus(projectId: string, nodeId: string, key: string) {
    try {
        const value = getReservation(projectId, nodeId, key);
        if (value) return { label: "已关联", value };
        return { label: "" };
    } catch {
        const value = memory.get(marker(projectId, nodeId));
        if (value && Date.now() >= value.expiresAt) return { label: "预留已过期 · 已阻止普通下单" };
        return { label: "关联待核 · 已阻止普通下单" };
    }
}
