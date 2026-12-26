import { ledgerStore, money, yuan } from "./production-cost-data";

export async function checkEpisodeBudget(projectId: string, episode: string, estimateMilli: number | null): Promise<string | null> {
    const ledger = await ledgerStore(projectId);
    const entry = ledger.budgets.find(([id]) => id === episode);
    if (!entry) return null;
    const budget = money(entry[1]);
    if (budget === null) return "本集预算无效，请重新设置";
    if (estimateMilli === null || !Number.isSafeInteger(estimateMilli) || estimateMilli < 0) return "本集批次报价未核，无法确认预算";
    return estimateMilli > budget ? "超出本集批次预算 " + yuan(estimateMilli - budget) : null;
}
