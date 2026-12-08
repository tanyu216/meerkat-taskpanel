/**
 * The dispatch receipt — "what skills did this run actually bring"
 * (TP-0589 · BM-15), derived from a session row's stored facts.
 *
 * The row stores only facts: the observed skill evidence (`telemetry.skills[]`,
 * each entry with the content hash captured **at delivery time** when one could
 * be taken) and the lane's role skill. The receipt is the tri-state view over
 * those facts, derived at the one wire boundary (`wire.mjs`
 * `sessionTelemetryToWire`) so no second projection can drift:
 *
 *   * `delivered`      — the skill's body entered the conversation context and
 *                        its content was fingerprinted at that moment;
 *   * `not_verified`   — a load was observed but no hash could be taken (a path
 *                        outside the catalog, a vanished dir): the name is
 *                        honest, the content unproven;
 *   * `not_delivered`  — the lane's role skill, expected on every dispatch, was
 *                        never observed: derived, never stored, so a row can
 *                        never lie about a delivery that did not happen.
 *
 * The vocabulary mirrors Multica's "Context received" execution-log receipt,
 * sized to what the loop can actually prove.
 *
 * Pure: no Node builtins, no I/O.
 */

/** The closed tri-state. */
export const SKILL_DELIVERY_STATES = Object.freeze(["delivered", "not_verified", "not_delivered"]);

/**
 * Build the receipt rows from a session row's facts.
 *
 * @param {{skills?: Array<{name: string, hash?: string|null}>|null, roleSkill?: string|null}} session
 * @returns {Array<{name: string, hash: string|null, delivery: string}>}
 *   sorted by name, so the wire answer is stable however the evidence arrived.
 */
export function buildDeliveryReceipt(session) {
  const skills = Array.isArray(session?.skills) ? session.skills : [];
  const roleSkill = typeof session?.roleSkill === "string" && session.roleSkill !== "" ? session.roleSkill : null;
  const rows = skills.map((skill) => ({
    name: skill.name,
    hash: typeof skill.hash === "string" && skill.hash !== "" ? skill.hash : null,
    delivery: typeof skill.hash === "string" && skill.hash !== "" ? "delivered" : "not_verified",
  }));
  const observedRole = rows.some((row) => row.name === roleSkill);
  if (roleSkill !== null && !observedRole) {
    rows.push({ name: roleSkill, hash: null, delivery: "not_delivered" });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}
