"""Write TDD's videos of a period as the `--history` file of `--follow plan`.

    uv run --with pymysql scripts/export-tdd-uploads.py 2026-01-01 2026-07-01 > uploads.jsonl

The connection comes from TDD_DB_HOST, TDD_DB_PORT, TDD_DB_USER,
TDD_DB_PASSWORD and TDD_DB_NAME.
"""

import json
import os
import sys

import pymysql

since, until = sys.argv[1:3]
connection = pymysql.connect(
    host=os.environ["TDD_DB_HOST"],
    port=int(os.environ["TDD_DB_PORT"]),
    user=os.environ["TDD_DB_USER"],
    password=os.environ["TDD_DB_PASSWORD"],
    database=os.environ.get("TDD_DB_NAME") or "tdd",
    charset="utf8mb4",
    connect_timeout=15,
)
with connection.cursor() as cursor:
    cursor.execute(
        """
        SELECT v.aid, v.mid, v.pubdate, v.title, v.tags, v.`desc`, v.code,
               m.name, f.follower
        FROM tdd_video v
        LEFT JOIN tdd_member m ON m.mid = v.mid
        LEFT JOIN tdd_member_follower_record f ON f.id = m.last_follower
        WHERE v.pubdate >= unix_timestamp(%s) AND v.pubdate < unix_timestamp(%s)
        """,
        (since, until),
    )
    for aid, mid, pubdate, title, tags, description, code, name, fans in cursor:
        upload = {
            "aid": aid,
            "mid": mid,
            "pubdate": pubdate,
            "title": title or "",
            "tag": (tags or "").replace(";", ","),
            "description": description or "",
            "alive": code == 0,
            "name": name,
            "fans": fans,
        }
        print(json.dumps(upload, ensure_ascii=False))
