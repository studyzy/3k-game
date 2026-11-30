export interface CampaignPlan {
  mode: string;
  plan: string;
  assignments: Record<string, string>;
  notes: string;
}

/** 跨回合战役记忆：模型在 end 里写下计划，下一回合开场原样回喂。 */
export class CampaignStore {
  private map = new Map<string, { value: CampaignPlan; at: number }>();
  private ttlMs: number;
  constructor(ttlMs = 30 * 60 * 1000) { this.ttlMs = ttlMs; }
  private key(k: string, v: number) { return k + "#" + v; }
  get(k: string | undefined, vstate: number): CampaignPlan | null {
    if (!k) return null;
    this.cleanup();
    return this.map.get(this.key(k, vstate))?.value ?? null;
  }
  update(k: string | undefined, vstate: number, plan: CampaignPlan): void {
    if (!k) return;
    this.map.set(this.key(k, vstate), { value: plan, at: Date.now() });
  }
  clear(): void { this.map.clear(); }
  private cleanup(): void {
    const now = Date.now();
    for (const [k, v] of this.map) if (now - v.at > this.ttlMs) this.map.delete(k);
  }
}
export const campaignStore = new CampaignStore();
