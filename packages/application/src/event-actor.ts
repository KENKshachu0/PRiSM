/**
 * The staff member a service was asked by, for the event it commits: named on
 * the call, or in what the visit it starts keeps of its making.
 */
export function actingStaff(input: { staffId?: unknown; metadata?: Record<string, unknown> | undefined }): { staffId?: string } {
  const staffId = typeof input.staffId === "string" ? input.staffId : input.metadata?.staffId;
  return typeof staffId === "string" ? { staffId } : {};
}
