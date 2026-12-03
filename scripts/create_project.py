#!/usr/bin/env python3
"""Create a relocatable local full-stack business foundation; never overwrite work."""
import argparse
import hashlib
import json
from pathlib import Path
import secrets
import shutil
import importlib.util


def composition_module():
    spec = importlib.util.spec_from_file_location("web_builder_composition", Path(__file__).with_name("composition.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def composition(brief, foundation):
    return composition_module().resolve(brief, foundation)


def compose_schema_packs(output, skill, foundation, admin_required):
    """Compose selected Drizzle packs exactly as Builder's internal generator.

    Only selected packs are exported from lib/schema.ts. Their versioned SQL
    fragments are concatenated in registry order after checksum verification,
    with the matching composed Drizzle snapshot/journal for future migrations.
    """
    module = composition_module()
    registry = module.load_schema_pack_registry()
    packs = module.select_schema_packs(foundation, admin_required)
    (output / "lib").mkdir(parents=True, exist_ok=True)
    (output / "lib/schema.ts").write_text(
        "".join(f'export * from "{pack["schemaExport"]}";\n' for pack in packs),
        encoding="utf-8")
    fragments = []
    for pack in packs:
        sql = (skill / pack["migration"]["file"]).read_text(encoding="utf-8")
        if hashlib.sha256(sql.encode()).hexdigest() != pack["migration"]["checksum"]:
            raise ValueError(
                f"Schema pack {pack['id']} migration checksum mismatch; update config/schema-packs.json")
        fragments.append(f"-- schema-pack: {pack['id']}@{pack['version']}\n{sql.strip()}")
    migration_sql = "\n--> statement-breakpoint\n".join(fragments) + "\n"
    drizzle_dir = output / "drizzle"
    (drizzle_dir / "meta").mkdir(parents=True, exist_ok=True)
    (drizzle_dir / "0000_foundation.sql").write_text(migration_sql, encoding="utf-8")
    snapshot_key = "+".join(pack["id"] for pack in packs)
    snapshot = registry.get("composedSnapshots", {}).get(snapshot_key)
    if not snapshot:
        raise ValueError(f"No composed Drizzle snapshot for schema packs {snapshot_key}")
    snapshot_content = (skill / snapshot["file"]).read_bytes()
    if hashlib.sha256(snapshot_content).hexdigest() != snapshot["checksum"]:
        raise ValueError(f"Composed snapshot checksum mismatch for {snapshot_key}")
    (drizzle_dir / "meta/0000_snapshot.json").write_bytes(snapshot_content)
    # Additional versioned pack migrations (e.g. commerce 0001_commerce_ops)
    # compose after the foundation, mirroring Builder's internal generator.
    entries = [{
        "idx": 0,
        "version": "6",
        "when": 1796318767754,
        "tag": "0000_foundation",
        "breakpoints": True,
    }]
    migration_index = 0
    for pack in packs:
        for extra in pack.get("migrations", []):
            migration_index += 1
            sql = (skill / extra["file"]).read_text(encoding="utf-8")
            if hashlib.sha256(sql.encode()).hexdigest() != extra["checksum"]:
                raise ValueError(
                    f"Schema pack {pack['id']} migration {extra['tag']} checksum mismatch; update config/schema-packs.json")
            tag = f"{migration_index:04d}_{extra['tag']}"
            (drizzle_dir / f"{tag}.sql").write_text(
                f"-- schema-pack: {pack['id']}@{pack['version']}\n{sql.strip()}\n",
                encoding="utf-8")
            entries.append({
                "idx": migration_index,
                "version": "6",
                "when": 1796318767754 + migration_index,
                "tag": tag,
                "breakpoints": True,
            })
    if migration_index:
        if not snapshot.get("latestFile") or not snapshot.get("latestChecksum"):
            raise ValueError(f"No latest composed snapshot for schema packs {snapshot_key}")
        latest_content = (skill / snapshot["latestFile"]).read_bytes()
        if hashlib.sha256(latest_content).hexdigest() != snapshot["latestChecksum"]:
            raise ValueError(f"Latest composed snapshot checksum mismatch for {snapshot_key}")
        (drizzle_dir / f"meta/{migration_index:04d}_snapshot.json").write_bytes(latest_content)
    (drizzle_dir / "meta/_journal.json").write_text(json.dumps({
        "version": "7",
        "dialect": "sqlite",
        "entries": entries,
    }, indent=2) + "\n", encoding="utf-8")
    state_dir = output / ".web-builder"
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / "schema-packs.json").write_text(json.dumps({
        "registryVersion": registry["version"],
        "packs": [{
            "id": pack["id"],
            "version": pack["version"],
            "tables": pack["tables"],
            "migrationChecksum": pack["migration"]["checksum"],
            "seed": pack["seed"],
        } for pack in packs],
        "migration": {
            "file": "drizzle/0000_foundation.sql",
            "checksum": hashlib.sha256(migration_sql.encode()).hexdigest(),
        },
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    shutil.rmtree(output / "migrations", ignore_errors=True)
    (output / "schema-pack-snapshot.json").unlink(missing_ok=True)
    (output / "schema-pack-snapshot-0001.json").unlink(missing_ok=True)
    return packs


def create(output, brief, foundation="standard"):
    if not isinstance(brief, dict):
        raise ValueError("brief must be a JSON object")
    for field in ("brand", "business", "locale"):
        if not isinstance(brief.get(field), str) or not brief[field].strip():
            raise ValueError(f"Missing brief field: {field}")
    if not isinstance(brief.get("modules"), list) or not all(isinstance(item, str) for item in brief["modules"]):
        raise ValueError("modules must be a list of strings")
    if "currency" in brief and (not isinstance(brief["currency"], str) or len(brief["currency"]) != 3 or not brief["currency"].isalpha()):
        raise ValueError("currency must be a three-letter currency code")
    output = Path(output).resolve()
    skill = Path(__file__).resolve().parent.parent
    if output == skill or output.is_relative_to(skill) or skill.is_relative_to(output):
        raise ValueError("Output must be outside the skill")
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise ValueError("Output is not empty; existing content was preserved")
    plan = composition(brief, foundation)
    admin_required = plan["adminRequired"]
    for layer in plan["assetLayers"]:
        shutil.copytree(skill / "assets" / layer, output, dirs_exist_ok=True)
    schema_packs = compose_schema_packs(output, skill, foundation, admin_required)
    seed_imports = ['import { closeDb } from "../lib/db";']
    seed_calls = []
    if admin_required:
        seed_imports.append('import { seedAdmin } from "../lib/seed-admin";')
        seed_calls.append("await seedAdmin();")
    if foundation == "commerce":
        seed_imports.append('import { seedCatalog } from "../lib/seed-catalog";')
        seed_calls.append("await seedCatalog();")
    (output / "scripts").mkdir(parents=True, exist_ok=True)
    (output / "scripts/seed.ts").write_text("\n".join(seed_imports) + "\nasync function seed() {\n" + "\n".join(seed_calls) + '\n}\nseed().finally(() => closeDb());\n', encoding="utf-8")
    payment_env = f'TEST_PAYMENT_SECRET="{secrets.token_hex(32)}"\n' if foundation == "commerce" else ""
    password = secrets.token_urlsafe(18) if admin_required else None
    admin_env = f'ADMIN_EMAIL="admin@local.test"\nADMIN_PASSWORD="{password}"\n' if admin_required else ""
    (output / ".env").write_text(
        'DATABASE_URL="file:./data.sqlite"\n' + admin_env + payment_env, encoding="utf-8")
    commerce_env_example = (
        'TEST_PAYMENT_SECRET=""\n'
        '# Commerce operations (optional; unconfigured providers fail closed).\n'
        '# See docs/STORE-SETUP.md. Never commit real secret keys.\n'
        'EASYSHIP_API_KEY=\n'
        'EASYSHIP_API_BASE_URL=https://public-api.easyship.com/2024-09\n'
        'RESEND_API_KEY=\n'
        'RESEND_FROM_EMAIL=\n'
        'STORE_ID=\n'
        'PAYPAL_MODE=sandbox\n'
        'PAYPAL_CLIENT_ID=\n'
        'PAYPAL_CLIENT_SECRET=\n'
        'PAYPAL_WEBHOOK_ID=\n'
        'STRIPE_PUBLISHABLE_KEY=\n'
        'STRIPE_SECRET_KEY=\n'
        'STRIPE_WEBHOOK_SECRET=\n'
    ) if foundation == "commerce" else ""
    (output / ".env.example").write_text(
        'DATABASE_URL="file:./data.sqlite"\n' + ('ADMIN_EMAIL="admin@local.test"\nADMIN_PASSWORD=""\n' if admin_required else "") +
        commerce_env_example, encoding="utf-8")
    if admin_required:
        (output / "LOCAL_ACCESS.md").write_text(
            "# Local test access\n\nEmail: admin@local.test\n\nPassword: " + password +
            "\n\nThese are local test credentials. Do not publish this file or .env.\n", encoding="utf-8")
    config = {"brand": brief["brand"], "locale": brief["locale"], "modules": brief["modules"], "adminRequired": admin_required,
              "schemaPacks": [pack["id"] for pack in schema_packs]}
    if "websiteType" in brief:
        config["websiteType"] = brief["websiteType"]
    if "region" in brief:
        config["region"] = brief["region"]
    if "currency" in brief:
        config["currency"] = brief["currency"].upper()
    (output / "site.config.json").write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    state_dir = output / ".web-builder"
    state_dir.mkdir(exist_ok=True)
    version_path = skill / "VERSION.json"
    skill_version = json.loads(version_path.read_text(encoding="utf-8")) if version_path.is_file() else {}
    state = {"schemaVersion": 1, "skill": skill_version, "brief": brief, "foundation": foundation,
             "schemaPacks": [{"id": pack["id"], "version": pack["version"], "tables": pack["tables"]}
                             for pack in schema_packs],
             "templates": {},
             "templateIntegration": "pending", "businessImplementation": "pending",
             "composition": plan,
             "adminArchitecture": {"mode": "fixed-canonical", "userSelectableTemplate": False,
                                   "extensionManifest": "lib/admin-extensions.tsx",
                                   "entry": "/admin", "login": "/admin/login", "separateLayout": True,
                                   "coreModules": ["roles", "permissions", "administrators", "audit", "settings", "seo", "password"]} if admin_required else None, "checks": {}}
    (state_dir / "project.json").write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output")
    parser.add_argument("--brief", required=True)
    parser.add_argument("--foundation", choices=("standard", "commerce"), default="standard")
    args = parser.parse_args()
    try:
        output = create(args.output, json.loads(Path(args.brief).read_text(encoding="utf-8-sig")), args.foundation)
    except (ValueError, OSError) as error:
        parser.exit(1, str(error) + "\n")
    print(f"Created business foundation: {output}\nNext: npm install; npm run setup; npm run dev\nTemplate migration remains pending.")


if __name__ == "__main__":
    main()
