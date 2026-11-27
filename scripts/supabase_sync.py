#!/usr/bin/env python3
"""Direct Supabase inventory sync, backup, duplicate scan, and merge/update tool."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
ENV_FILE = ROOT / ".env"
BACKUP_DIR = ROOT / "backups"


def load_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if path.exists():
        for raw_line in path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            env[key.strip()] = val.strip().strip('"').strip("'")
    for key in ("VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY", "SUPABASE_URL", "SUPABASE_ANON_KEY"):
        if os.environ.get(key):
            env[key] = os.environ[key].strip()
    return env


def get_supabase_config() -> tuple[str, str]:
    env = load_env(ENV_FILE)
    url = (env.get("SUPABASE_URL") or env.get("VITE_SUPABASE_URL") or "").rstrip("/")
    key = env.get("SUPABASE_ANON_KEY") or env.get("VITE_SUPABASE_ANON_KEY") or ""
    if not url or not key:
        raise RuntimeError("Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY in .env")
    return url, key


def rest_request(
    base_url: str,
    api_key: str,
    method: str,
    path: str,
    body: Any = None,
    prefer: str = "return=representation",
) -> Any:
    payload = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {
        "apikey": api_key,
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Prefer": prefer,
    }
    req = urllib.request.Request(f"{base_url}/rest/v1/{path}", data=payload, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Supabase HTTP {exc.code} on {method} {path}: {detail}") from exc


def normalize_text(value: Any = "") -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", str(value or ""))).strip()


def sanitize_list(values: Any) -> list[str]:
    if not isinstance(values, list):
        return []
    seen: set[str] = set()
    out: list[str] = []
    for entry in values:
        text = normalize_text(entry)
        if text and text not in seen:
            seen.add(text)
            out.append(text)
    return out


def build_placement_tags(row: dict[str, Any]) -> list[str]:
    status = row.get("status") or "active"
    area = normalize_text(row.get("area"))
    first_tag = "暫存區" if status == "staging" else area.replace("家裡-", "")
    candidates = [
        first_tag,
        normalize_text(row.get("location")),
        normalize_text(row.get("parent_label")),
        normalize_text(row.get("child_label")),
    ]
    return sanitize_list(candidates)


def create_search_text(row: dict[str, Any]) -> str:
    parts = [
        normalize_text(row.get("area")),
        normalize_text(row.get("location")),
        normalize_text(row.get("parent_label")),
        normalize_text(row.get("child_label")),
        normalize_text(row.get("reason")),
        normalize_text(row.get("name")),
        normalize_text(row.get("staging_note")),
        normalize_text(row.get("llm_suggestion")),
        normalize_text(row.get("status") or "active"),
        *sanitize_list(row.get("aliases")),
        *sanitize_list(row.get("tags")),
    ]
    return " ".join(p for p in parts if p)


def merge_placement_tags(existing: dict[str, Any] | None, updated: dict[str, Any]) -> list[str]:
    old_placement = set(build_placement_tags(existing)) if existing else set()
    custom_tags = [t for t in sanitize_list((existing or {}).get("tags")) if t not in old_placement]
    return sanitize_list([*custom_tags, *build_placement_tags(updated)])


def fetch_all_items(base_url: str, api_key: str) -> list[dict[str, Any]]:
    rows = rest_request(base_url, api_key, "GET", "storage_items?select=*&order=id.asc")
    return rows or []


def save_backup(rows: list[dict[str, Any]], prefix: str = "inventory") -> Path:
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    path = BACKUP_DIR / f"{prefix}-{ts}.json"
    path.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    (BACKUP_DIR / "latest.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def norm_key(name: str) -> str:
    cleaned = unicodedata.normalize("NFKC", name).lower()
    cleaned = re.sub(r"[（(][^）)]*[）)]", "", cleaned)
    cleaned = re.sub(r"[\s\-_/、,，.。·]+", "", cleaned)
    return cleaned


def find_duplicate_candidates(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_norm: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        key = norm_key(row.get("name", ""))
        if key:
            by_norm.setdefault(key, []).append(row)

    exact_groups = [
        {"reason": "同規格化名稱", "items": group}
        for group in by_norm.values()
        if len(group) > 1
    ]

    # Also check substring containment for potential near-duplicates (len >= 2)
    items_sorted = sorted(rows, key=lambda r: len(norm_key(r.get("name", ""))))
    seen_pairs: set[tuple[str, str]] = set()
    for group in exact_groups:
        ids = [r["id"] for r in group["items"]]
        for i in range(len(ids)):
            for j in range(i + 1, len(ids)):
                seen_pairs.add(tuple(sorted((ids[i], ids[j]))))

    near_pairs: list[dict[str, Any]] = []
    for i, a in enumerate(items_sorted):
        ka = norm_key(a.get("name", ""))
        if len(ka) < 2:
            continue
        for b in items_sorted[i + 1 :]:
            kb = norm_key(b.get("name", ""))
            if ka == kb:
                continue
            pair = tuple(sorted((a["id"], b["id"])))
            if pair in seen_pairs:
                continue
            if ka in kb:
                near_pairs.append({"reason": f"名稱包含「{a['name']}」", "items": [a, b]})
                seen_pairs.add(pair)

    return [*exact_groups, *near_pairs]


def cmd_pull(_args: argparse.Namespace) -> None:
    base_url, api_key = get_supabase_config()
    rows = fetch_all_items(base_url, api_key)
    backup_path = save_backup(rows, "pull")

    active = [r for r in rows if (r.get("status") or "active") == "active"]
    staging = [r for r in rows if r.get("status") == "staging"]
    dups = find_duplicate_candidates(rows)

    print(f"已備份 {len(rows)} 筆資料至: {backup_path}")
    print(f"正式收納: {len(active)} 筆 | 暫存區: {len(staging)} 筆")

    if staging:
        print("\n=== 暫存區清單 ===")
        for item in staging:
            print(
                f"- [{item['id']}] {item['name']} | 暫存說明: {item.get('staging_note') or '無'} | "
                f"LLM建議: {item.get('llm_suggestion') or '無'}"
            )
    else:
        print("\n=== 暫存區清單 ===\n（目前為空）")

    print(f"\n=== 系統初篩疑似重複/包含名稱 ({len(dups)} 組) ===")
    for group in dups:
        labels = [f"[{r['id']}] {r['name']} ({r.get('area', '')} > {r.get('location', '')})" for r in group["items"]]
        print(f"- {group['reason']}: " + "  <-->  ".join(labels))


def cmd_apply(args: argparse.Namespace) -> None:
    plan_path = Path(args.plan)
    if not plan_path.exists():
        raise RuntimeError(f"Plan file not found: {plan_path}")
    plan = json.loads(plan_path.read_text(encoding="utf-8"))

    base_url, api_key = get_supabase_config()
    rows = fetch_all_items(base_url, api_key)
    by_id = {r["id"]: r for r in rows}

    updates = plan.get("updates", [])
    merges = plan.get("merges", [])

    if not updates and not merges:
        print("計劃中沒有 updates 或 merges，無變更。")
        return

    # Validate everything before touching remote DB
    prepared_updates: list[tuple[str, dict[str, Any]]] = []
    for entry in updates:
        item_id = entry["id"]
        if item_id not in by_id:
            raise RuntimeError(f"Update target not found: {item_id}")
        existing = dict(by_id[item_id])
        patch = dict(entry.get("patch", {}))
        merged = {**existing, **patch}
        merged["name"] = normalize_text(merged.get("name"))
        if not merged["name"]:
            raise RuntimeError(f"Item {item_id} cannot have empty name")
        merged["aliases"] = sanitize_list(merged.get("aliases"))
        if "tags" in patch:
            merged["tags"] = sanitize_list(patch["tags"])
        else:
            merged["tags"] = merge_placement_tags(existing, merged)
        merged["search_text"] = create_search_text(merged)
        merged["updated_at"] = datetime.now(timezone.utc).isoformat()
        prepared_updates.append((item_id, merged))

    prepared_merges: list[tuple[str, dict[str, Any], list[str]]] = []
    for entry in merges:
        keep_id = entry["keep_id"]
        remove_ids = list(entry.get("remove_ids", []))
        if keep_id not in by_id:
            raise RuntimeError(f"Merge keep_id not found: {keep_id}")
        for rid in remove_ids:
            if rid not in by_id:
                raise RuntimeError(f"Merge remove_id not found: {rid}")
            if rid == keep_id:
                raise RuntimeError(f"keep_id {keep_id} cannot also be in remove_ids")

        keep_row = dict(by_id[keep_id])
        removed_rows = [by_id[rid] for rid in remove_ids]

        final_name = normalize_text(entry.get("merged_name") or keep_row["name"])
        collected_aliases = [
            *sanitize_list(keep_row.get("aliases")),
            *( [keep_row["name"]] if normalize_text(keep_row["name"]) != final_name else [] ),
        ]
        for r in removed_rows:
            if normalize_text(r.get("name")) != final_name:
                collected_aliases.append(r["name"])
            collected_aliases.extend(sanitize_list(r.get("aliases")))
        collected_aliases.extend(sanitize_list(entry.get("aliases_add", [])))

        updated_keep = {**keep_row}
        for field in ("area", "location", "parent_label", "child_label", "reason", "status", "staging_note", "llm_suggestion"):
            if field in entry and entry[field] is not None:
                updated_keep[field] = normalize_text(entry[field])

        updated_keep["name"] = final_name
        updated_keep["aliases"] = [a for a in sanitize_list(collected_aliases) if a != final_name]

        old_placement = set(build_placement_tags(keep_row))
        custom_tags = [t for t in sanitize_list(keep_row.get("tags")) if t not in old_placement]
        for r in removed_rows:
            r_placement = set(build_placement_tags(r))
            custom_tags.extend([t for t in sanitize_list(r.get("tags")) if t not in r_placement])
        updated_keep["tags"] = sanitize_list([*custom_tags, *build_placement_tags(updated_keep)])
        updated_keep["search_text"] = create_search_text(updated_keep)
        updated_keep["updated_at"] = datetime.now(timezone.utc).isoformat()
        prepared_merges.append((keep_id, updated_keep, remove_ids))

    if args.dry_run:
        print(f"[DRY RUN] 將執行 {len(prepared_updates)} 筆更新、{len(prepared_merges)} 組合併。")
        for item_id, row in prepared_updates:
            print(f"  UPDATE [{item_id}] {row['name']} -> {row.get('area')} > {row.get('location')} ({row.get('status')})")
        for keep_id, row, rids in prepared_merges:
            print(f"  MERGE  [{keep_id}] {row['name']} (併入 {rids}, 別名={row['aliases']})")
        return

    backup_path = save_backup(rows, "pre-apply")
    print(f"寫入前已自動備份至: {backup_path}")

    for item_id, row in prepared_updates:
        q = urllib.parse.quote(item_id, safe="")
        rest_request(base_url, api_key, "PATCH", f"storage_items?id=eq.{q}", body=row, prefer="return=minimal")
        print(f"✓ 已更新 [{item_id}] {row['name']}")

    for keep_id, row, rids in prepared_merges:
        kq = urllib.parse.quote(keep_id, safe="")
        rest_request(base_url, api_key, "PATCH", f"storage_items?id=eq.{kq}", body=row, prefer="return=minimal")
        for rid in rids:
            rq = urllib.parse.quote(rid, safe="")
            rest_request(base_url, api_key, "DELETE", f"storage_items?id=eq.{rq}", prefer="return=minimal")
        print(f"✓ 已合併 [{keep_id}] {row['name']}（移除 {rids}，保留別名 {row['aliases']}）")


def cmd_restore(args: argparse.Namespace) -> None:
    backup_path = Path(args.backup)
    if not backup_path.exists():
        raise RuntimeError(f"Backup file not found: {backup_path}")
    rows = json.loads(backup_path.read_text(encoding="utf-8"))
    if not isinstance(rows, list):
        raise RuntimeError("Invalid backup JSON format")

    base_url, api_key = get_supabase_config()
    current = fetch_all_items(base_url, api_key)
    pre_path = save_backup(current, "pre-restore")
    print(f"還原前已備份目前線上資料至: {pre_path}")

    rest_request(base_url, api_key, "POST", "storage_items?on_conflict=id", body=rows, prefer="resolution=merge-duplicates,return=minimal")
    print(f"✓ 已從 {backup_path} 還原 {len(rows)} 筆資料。")


def main() -> int:
    parser = argparse.ArgumentParser(description="Supabase storage_items sync & merge CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_pull = sub.add_parser("pull", help="Backup live DB and print staging & duplicate candidates")
    p_pull.set_defaults(func=cmd_pull)

    p_apply = sub.add_parser("apply", help="Apply reviewed updates and merges with pre-write backup")
    p_apply.add_argument("--plan", required=True, help="Path to JSON plan file")
    p_apply.add_argument("--dry-run", action="store_true", help="Preview without writing")
    p_apply.set_defaults(func=cmd_apply)

    p_restore = sub.add_parser("restore", help="Restore items from a backup JSON snapshot")
    p_restore.add_argument("backup", help="Path to backup JSON file")
    p_restore.set_defaults(func=cmd_restore)

    args = parser.parse_args()
    try:
        args.func(args)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
