import type { IdentityPricingRule } from "../../api";

/** Copy legacy groups as an empty rule list without changing the fallback. */
export function identityPricingDraft(rules?: readonly IdentityPricingRule[]): IdentityPricingRule[] {
  return (rules ?? []).map((rule) => ({ ...rule, identityGroupIds: [...rule.identityGroupIds] }));
}

/** Moving a row changes first-match precedence, not the rule's content. */
export function moveIdentityPricingRule(rules: IdentityPricingRule[], index: number, direction: -1 | 1): IdentityPricingRule[] {
  const target = index + direction;
  if (index < 0 || index >= rules.length || target < 0 || target >= rules.length) return rules;
  const next = [...rules];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}
