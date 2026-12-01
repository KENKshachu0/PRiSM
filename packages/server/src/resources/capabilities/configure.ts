/**
 * Editing capability bindings. Reading goes through `device.ts`; every edit
 * is made here, so every stored config has passed the catalog's schema.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { configEffect, type ConfigEffect } from "../../events/config-events.js";
import { capabilitySpec, legacyCoin, type CapabilityId } from "./catalog.js";

/** A capability exactly as stored: secrets are still encrypted. */
export type StoredCapability = {
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  credentialHash: string | null;
};

function parseObject(value: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function storedCapabilities(
  db: D1DatabaseLike,
  shopId: string,
  deviceId: string,
): Promise<Map<CapabilityId, StoredCapability>> {
  const rows = (
    await db
      .prepare(
        `SELECT capability, config_json, secret_json, credential_hash
         FROM device_capabilities WHERE shop_id = ? AND device_id = ?`,
      )
      .bind(shopId, deviceId)
      .all<{ capability: string; config_json: string; secret_json: string; credential_hash: string | null }>()
  ).results;
  const stored = new Map<CapabilityId, StoredCapability>();
  for (const row of rows) {
    const spec = capabilitySpec(row.capability);
    if (!spec) continue;
    const secrets = Object.fromEntries(
      Object.entries(parseObject(row.secret_json)).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string" && !!entry[1],
      ),
    );
    const config = parseObject(row.config_json);
    stored.set(spec.id, { config: spec.stored?.(config) ?? config, secrets, credentialHash: row.credential_hash });
  }
  // An IO stored with its coin in it is edited as the IO and a coin of its own.
  const io = stored.get("hinata_io");
  const moved = io ? legacyCoin(io.config) : null;
  if (io && moved) {
    stored.set("hinata_io", { ...io, config: moved.io });
    if (moved.coin && !stored.has("coin")) stored.set("coin", { config: moved.coin, secrets: {}, credentialHash: null });
  }
  return stored;
}

/**
 * The effects that make the device's capabilities exactly `next`. A capability
 * missing from `next` is unbound. Throws when a config does not match the catalog.
 *
 * Each is compared with the row as stored, not as `storedCapabilities` reads
 * it: a save also brings a row kept in an older shape to the current one.
 */
export async function capabilityEffects(
  db: D1DatabaseLike,
  input: {
    shopId: string;
    deviceId: string;
    /** What the log calls the resource. */
    resourceName: string;
    next: ReadonlyMap<CapabilityId, StoredCapability>;
  },
): Promise<Array<ConfigEffect | null>> {
  const rows = (
    await db
      .prepare("SELECT * FROM device_capabilities WHERE shop_id = ? AND device_id = ?")
      .bind(input.shopId, input.deviceId)
      .all<Record<string, string | null>>()
  ).results;
  const before = new Map(rows.map(({ shop_id: _shop, device_id: _device, capability, ...row }) => [capability!, row]));
  const effect = (capability: string, after: Record<string, string | null> | null) => configEffect(
    "capability",
    { device_id: input.deviceId, capability },
    `${input.resourceName} · ${capabilitySpec(capability)?.label ?? capability}`,
    before.get(capability) ?? null,
    after,
  );
  const kept = new Set<string>();
  const effects: Array<ConfigEffect | null> = [];
  for (const [id, capability] of input.next) {
    const spec = capabilitySpec(id)!;
    const config = spec.config.parse(capability.config);
    const unknownSecret = Object.keys(capability.secrets).find((name) => !spec.secrets.includes(name));
    if (unknownSecret) throw new Error(`Capability ${id} has no secret named ${unknownSecret}`);
    kept.add(id);
    effects.push(effect(id, {
      config_json: JSON.stringify(config),
      secret_json: JSON.stringify(capability.secrets),
      credential_hash: capability.credentialHash,
    }));
  }
  for (const capability of before.keys()) if (!kept.has(capability)) effects.push(effect(capability, null));
  return effects;
}
