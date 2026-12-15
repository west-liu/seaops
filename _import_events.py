# -*- coding: utf-8 -*-
"""
把 CES 活动表（Google Sheet 导出的 CSV）灌进 SeaOps。

用法：
  python _import_events.py 活动表.csv
  python _import_events.py 活动表.csv --dry            # 只打印解析结果，不写文件

表头随便怎么叫，脚本按关键词认列：
  名称 name/title/活动/event
  主办 host/主办方/组织
  日期 date/日期（支持 1/6、2027-01-06、1月6日）
  开始 start/开始时间/time
  结束 end/结束时间
  地点 where/地点/场馆/location/venue
  链接 url/链接/link/luma/报名
  类型 type/类型/kind（写 party/派对/after → 派对；写 side/沙龙/白天 → 沙龙）

跨天：CES 首日 1/6 = day 0。
结果写回 index.html 的 SEAOPS_SIDE_BEGIN / SEAOPS_SIDE_END 之间，
并另存 _side_events.json 方便核对。
"""
import csv, io, json, re, sys, os

REPO = r"D:\projects\05-ops\hackathon\20261205-zhihu\_repo\index.html"
OUT_JSON = r"D:\projects\05-ops\hackathon\20261205-zhihu\_repo\_side_events.json"

DAY_BASE = {  # 展会首日 → day 0
    'ces': (2027, 1, 6),
    'chtf': (2026, 11, 26),
}

HEAD_KEYS = {
    'title': ['名称', '活动名', 'title', 'event', 'name', '活动'],
    'host': ['主办', 'host', '组织', 'organizer'],
    'date': ['日期', 'date', 'day'],
    'start': ['开始时间', 'start', 'time', '时间'],
    'end': ['结束时间', 'end'],
    'where': ['地点', 'where', 'location', 'venue', '场馆', '地址'],
    'url': ['链接', 'link', 'url', '报名', 'luma', 'registration'],
    'type': ['类型', 'type', 'kind', '分类'],
    'signup': ['门槛', 'signup', '票', '报名方式', 'ticket'],
    'tags': ['标签', 'tag', '主题', 'topic'],
    'note': ['备注', 'note', 'desc', '说明'],
}


def pick_col(header, aliases):
    for i, h in enumerate(header):
        hl = str(h).strip().lower()
        if not hl:
            continue
        for a in aliases:
            if a.lower() in hl:
                return i
    return -1


def norm_time(v):
    s = str(v or '').strip()
    m = re.search(r'(\d{1,2})[:：](\d{2})', s)
    if m:
        return '%02d:%s' % (int(m.group(1)), m.group(2))
    m = re.search(r'^(\d{1,2})\s*(am|pm)?$', s, re.I)
    if m:
        h = int(m.group(1)); ap = (m.group(2) or '').lower()
        if ap == 'pm' and h < 12: h += 12
        if ap == 'am' and h == 12: h = 0
        return '%02d:00' % h
    return ''


def day_index(date_str, ev='ces'):
    s = str(date_str or '')
    y0, m0, d0 = DAY_BASE.get(ev, DAY_BASE['ces'])
    from datetime import date
    base = date(y0, m0, d0)
    m = re.search(r'(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})', s)
    if m:
        d = date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    else:
        m = re.match(r'\s*(\d{1,2})\s*[/.\-月]\s*(\d{1,2})', s)
        if not m:
            return None
        mm, dd = int(m.group(1)), int(m.group(2))
        d = date(y0 if mm >= 1 else y0, mm, dd)
    return (d - base).days


def guess_kind(raw_type, start):
    t = str(raw_type or '').lower()
    if any(k in t for k in ['party', '派对', 'after', '酒会', 'networking', 'dinner', '晚宴']):
        return 'party'
    if any(k in t for k in ['side', '沙龙', '白天', 'coffee', 'meetup', 'workshop']):
        return 'side'
    return 'party' if start and start >= '17:00' else 'side'


def make_id(title, day, start):
    base = re.sub(r'[^a-z0-9]+', '-', str(title).lower())[:24].strip('-')
    return '%s-d%s-%s' % (base or 'evt', day, start.replace(':', ''))


def parse(csv_path, ev='ces'):
    raw = io.open(csv_path, encoding='utf-8-sig', errors='ignore').read()
    rows = list(csv.reader(io.StringIO(raw)))
    if not rows:
        return []
    header = rows[0]
    idx = {k: pick_col(header, v) for k, v in HEAD_KEYS.items()}
    if idx['title'] < 0:
        raise SystemExit('没找到名称列，表头现在是：%s' % header)
    out, seen = [], set()
    for r in rows[1:]:
        get = lambda k: (r[idx[k]].strip() if idx[k] >= 0 and idx[k] < len(r) else '')
        title = get('title')
        if not title or len(title) < 3:
            continue
        day = day_index(get('date'), ev)
        start = norm_time(get('start'))
        if day is None or not start:
            continue
        kind = guess_kind(get('type'), start)
        key = (title, day, start)
        if key in seen:
            continue
        seen.add(key)
        out.append({
            'id': make_id(title, day, start),
            'ev': ev,
            'title': title,
            'host': get('host'),
            'day': day,
            't': start,
            'end': norm_time(get('end')),
            'kind': kind,
            'where': get('where'),
            'url': get('url'),
            'signup': get('signup'),
            'tags': [x for x in re.split(r'[,，/、]', get('tags')) if x.strip()][:4],
            'note': get('note'),
        })
    out.sort(key=lambda e: (e['day'], e['t']))
    return out


def to_js(items):
    lines = ['const SIDE_EVENTS = [']
    for e in items:
        lines.append('  ' + json.dumps(e, ensure_ascii=False) + ',')
    lines.append('];')
    return '\n'.join(lines)


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    path = sys.argv[1]
    dry = '--dry' in sys.argv
    items = parse(path)
    print('解析到 %d 场（派对 %d / 沙龙 %d）' % (
        len(items), sum(1 for e in items if e['kind'] == 'party'), sum(1 for e in items if e['kind'] == 'side')))
    for e in items[:5]:
        print('  d%d %s %s [%s]' % (e['day'], e['t'], e['title'][:30], e['kind']))
    if dry:
        return
    io.open(OUT_JSON, 'w', encoding='utf-8', newline='').write(json.dumps(items, ensure_ascii=False, indent=1))
    src = io.open(REPO, encoding='utf-8').read()
    b = src.find('/* SEAOPS_SIDE_BEGIN')
    e2 = src.find('/* SEAOPS_SIDE_END */')
    if b < 0 or e2 < 0:
        raise SystemExit('index.html 里没找到 SEAOPS_SIDE 标记')
    head_end = src.find('\n', b)
    new = src[:head_end + 1] + to_js(items) + '\n' + src[e2:]
    io.open(REPO, 'w', encoding='utf-8', newline='').write(new)
    print('已写入 index.html 和 _side_events.json')


if __name__ == '__main__':
    main()
