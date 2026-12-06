// The leader's settings, pure: the plugin's options give the defaults and
// each developer's `leader` section in ~/.claude/jobdesk/config.json overrides them.

export type LeadSettings = { model: string; effort?: Effort; compactAt: number; idleMinutes: number; idleMinTokens: number; delegateOnly?: boolean }
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** The developer's `leader` settings over the defaults; unknown or out-of-range values are ignored. */
export function leadSettings(defaults: LeadSettings, raw: unknown): LeadSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const n = (v: unknown, min: number) => (typeof v === 'number' && Number.isFinite(v) && v >= min ? v : undefined)
  return {
    model: typeof r.model === 'string' ? r.model.trim() : defaults.model,
    effort: EFFORTS.includes(r.effort as Effort) ? (r.effort as Effort) : defaults.effort,
    compactAt: n(r.compactAt, 0) ?? defaults.compactAt,
    idleMinutes: n(r.idleMinutes, 0) ?? defaults.idleMinutes,
    idleMinTokens: n(r.idleMinTokens, 0) ?? defaults.idleMinTokens,
    delegateOnly: typeof r.delegateOnly === 'boolean' ? r.delegateOnly : defaults.delegateOnly,
  }
}
