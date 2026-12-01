import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";

const MIGRATION = "20261201155026_staff_records_follow_membership.sql";
const directory = resolve(import.meta.dir, "../../../migrations");
const apply = (sqlite: Database, name: string) => {
  for (const sql of splitD1MigrationStatements(readFileSync(resolve(directory, name), "utf8"))) sqlite.run(sql);
};

describe("staff records follow membership", () => {
  it("takes back what removed members were left holding, and names records for people", () => {
    const sqlite = new Database(":memory:");
    for (const name of readdirSync(directory).filter((file) => file.endsWith(".sql") && file < MIGRATION).sort()) apply(sqlite, name);
    sqlite.run("INSERT INTO users(id,role) VALUES ('owner','user'),('kept','user'),('gone','user'),('platform','admin')");
    sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','code','Arcade',0,0,80,'owner')");
    sqlite.run("INSERT INTO auth_identities(id,user_id,provider,provider_subject,username,display_name) VALUES ('i1','kept','munet','1','kept_name','小林'),('i2','gone','munet','2','gone_name','')");
    sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('m1','shop','kept','staff')");
    const now = new Date().toISOString();
    for (const [user, name] of [["kept", "kept"], ["gone", "gone"], ["platform", "平台管理员"]]) {
      sqlite.run("INSERT INTO staff_users(shop_id,id,username,display_name,password_hash,password_salt,role,status,created_at,updated_at) VALUES ('shop',?,?,?,'h','s','manager','active',?,?)",
        [`account:${user}`, `account:${user}`, name!, now, now]);
      sqlite.run("INSERT INTO shop_staff_accounts(shop_id,user_id,staff_id) VALUES ('shop',?,?)", [user!, `account:${user}`]);
    }

    apply(sqlite, MIGRATION);

    expect(sqlite.query("SELECT id, display_name AS name, status FROM staff_users ORDER BY id").all()).toEqual([
      { id: "account:gone", name: "gone_name", status: "disabled" },
      { id: "account:kept", name: "小林", status: "active" },
      // A platform administrator works at shops without joining them; a name someone gave stays.
      { id: "account:platform", name: "平台管理员", status: "active" },
    ]);
    sqlite.close();
  });
});
