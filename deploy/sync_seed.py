#!/usr/bin/env python3
"""为「跨基线语料同步」冒烟准备隔离数据（不触碰 data/ 与 recordings/ 生产目录）。

用法：python deploy/sync_seed.py [目标目录=.tmp_sync_test]
生成：corpus.json（7 条：B001/B002/B003 各 2 条同名语料 + B002 独有 1 条
      C007，用于验证「后台同步两条的同时仍可录第三条」）、baselines.json（B001/B002/B003）、空台账。
"""
import json
import os
import sys

root = sys.argv[1] if len(sys.argv) > 1 else '.tmp_sync_test'
data = os.path.join(root, 'data')
os.makedirs(data, exist_ok=True)

corpus = [
    {'id': 'C001', 'source_no': 1, 'faq_id': 'F01', 'destination': '示例站', 'baseline': '去示例站怎么走', 'text': '去示例站怎么走', 'accent': '河南话'},
    {'id': 'C002', 'source_no': 2, 'faq_id': 'F02', 'destination': '二七广场', 'baseline': '到二七广场', 'text': '到二七广场', 'accent': '河南话'},
    {'id': 'C003', 'source_no': 3, 'faq_id': 'F01', 'destination': '示例站', 'baseline': '去示例站怎么走', 'text': '去示例站怎么走。', 'accent': '河南话'},
    {'id': 'C004', 'source_no': 4, 'faq_id': 'F02', 'destination': '二七广场', 'baseline': '到二七广场', 'text': '到二七广场', 'accent': '河南话'},
    {'id': 'C005', 'source_no': 5, 'faq_id': 'F01', 'destination': '示例站', 'baseline': '去示例站怎么走', 'text': ' 去示例站怎么走 ', 'accent': '河南话'},
    {'id': 'C006', 'source_no': 6, 'faq_id': 'F02', 'destination': '二七广场', 'baseline': '到二七广场', 'text': '到二七广场', 'accent': '河南话'},
    # C007 仅在 B002：没有任何基线录过，用于验证同步进行中仍可录「待录」语料
    {'id': 'C007', 'source_no': 7, 'faq_id': 'F03', 'destination': '示例站东广场', 'baseline': '示例站东广场怎么走', 'text': '示例站东广场怎么走', 'accent': '河南话'},
]

baselines = [
    {'id': 'B001', 'name': '基线一', 'description': '初始 2 条', 'enabled': True, 'is_default': False,
     'corpus_ids': ['C001', 'C002'], 'created_at': '2026-11-28T08:00:00.000Z', 'updated_at': '2026-11-28T08:00:00.000Z'},
    {'id': 'B002', 'name': '基线二', 'description': '带句号的同名语料', 'enabled': True, 'is_default': True,
     'corpus_ids': ['C003', 'C004', 'C007'], 'created_at': '2026-11-28T08:00:00.000Z', 'updated_at': '2026-11-28T08:00:00.000Z'},
    {'id': 'B003', 'name': '基线三', 'description': '带首尾空格的同名语料', 'enabled': True, 'is_default': False,
     'corpus_ids': ['C005', 'C006'], 'created_at': '2026-11-28T08:00:00.000Z', 'updated_at': '2026-11-28T08:00:00.000Z'},
]

with open(os.path.join(data, 'corpus.json'), 'w', encoding='utf-8') as f:
    json.dump(corpus, f, ensure_ascii=False, indent=2)
with open(os.path.join(data, 'baselines.json'), 'w', encoding='utf-8') as f:
    json.dump(baselines, f, ensure_ascii=False, indent=2)
with open(os.path.join(data, 'sessions.json'), 'w', encoding='utf-8') as f:
    f.write('{}')
for name in ('ledger.jsonl', 'trash.jsonl', 'oplog.jsonl'):
    open(os.path.join(data, name), 'w', encoding='utf-8').close()

print('seeded', root, 'corpus', len(corpus), 'baselines', len(baselines))
