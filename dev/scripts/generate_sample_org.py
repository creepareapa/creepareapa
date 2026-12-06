#!/usr/bin/env python3
"""Generate a deterministic fake company (~150 people) as LDIF + JSON.

AD-like attributes only: facts (name, mail, title, department, manager, enabled).
No team/product structure is emitted on purpose -- that is what org-manager adds.

Also writes structure.json (groups + memberships) to <struct_dir> if given: the
declared org structure with deliberately imperfect data (multi-team people,
stale leavers, unassigned joiners) so the data-quality rules have work to do.

Usage: generate_sample_org.py <ldap_out_dir> [<struct_dir>]
"""
import json
import random
import sys
from pathlib import Path

BASE = "dc=example,dc=com"
PEOPLE = f"ou=People,{BASE}"
rnd = random.Random(42)

FIRST = ("Ada Alan Amir Anya Ben Bianca Carlos Chloe Dev Diana Eli Elena Farid Fiona Gus Hana "
         "Ivan Iris Jack Jade Kai Kira Leo Lena Marco Maya Nico Nora Omar Pia Quinn Rosa Sam "
         "Tara Uma Vik Wren Xan Yara Zane").split()
LAST = ("Adler Baker Chen Diaz Evans Fox Garcia Hill Ito Jones Khan Lopez Meyer Nash Ortiz "
        "Patel Quist Reyes Singh Tran Usman Vega Wong Xu Young Zhou").split()

# department -> (director title, [(manager title, [report titles...])])
DEPTS = {
    "Engineering": ["Platform", "Payments", "Mobile", "Data", "Search"],
    "Product": ["Growth", "Core"],
    "Design": ["Brand", "Product Design"],
    "Operations": ["IT", "Support", "Finance"],
}
REPORT_TITLES = {
    "Engineering": ["Software Engineer", "Senior Software Engineer", "SRE", "QA Engineer"],
    "Product": ["Product Manager", "Business Analyst"],
    "Design": ["Designer", "UX Researcher"],
    "Operations": ["Analyst", "Specialist", "Coordinator"],
}

people, used = [], set()


def mk(title, dept, manager, enabled=True):
    while True:
        f, l = rnd.choice(FIRST), rnd.choice(LAST)
        sam = (f[0] + l).lower()
        if sam not in used:
            used.add(sam)
            break
    p = dict(sam=sam, first=f, last=l, mail=f"{f}.{l}@example.com".lower(),
             title=title, department=dept, manager=manager, enabled=enabled)
    people.append(p)
    return p


ceo = mk("Chief Executive Officer", "Executive", None)
for dept, subs in DEPTS.items():
    head = mk(f"VP {dept}", dept, ceo["sam"])
    for sub in subs:
        mgr = mk(f"{sub} Engineering Manager" if dept == "Engineering" else f"{sub} Lead",
                 dept, head["sam"])
        mgr["sub"] = sub
        for _ in range(rnd.randint(6, 12)):
            mk(rnd.choice(REPORT_TITLES[dept]), dept, mgr["sam"])
# a few leavers (disabled in AD) to exercise leaver handling
for p in rnd.sample([x for x in people if x["manager"]], 4):
    p["enabled"] = False


def dn(p):
    return f"uid={p['sam']},{PEOPLE}"


def ldif():
    out = [f"dn: {BASE}", "objectClass: top", "objectClass: dcObject", "objectClass: organization",
           "o: Example", "dc: example", "",
           f"dn: {PEOPLE}", "objectClass: organizationalUnit", "ou: People", ""]
    by_sam = {p["sam"]: p for p in people}
    for p in people:
        out += [f"dn: {dn(p)}", "objectClass: inetOrgPerson", "objectClass: top",
                f"uid: {p['sam']}", f"cn: {p['first']} {p['last']}", f"givenName: {p['first']}",
                f"sn: {p['last']}", f"mail: {p['mail']}", f"title: {p['title']}",
                f"departmentNumber: {p['department']}",
                "userPassword: password",  # dev only
                f"employeeType: {'active' if p['enabled'] else 'disabled'}"]
        if p["manager"]:
            out.append(f"manager: {dn(by_sam[p['manager']])}")
        out.append("")
    return "\n".join(out)


out_dir = Path(sys.argv[1])
out_dir.mkdir(parents=True, exist_ok=True)
(out_dir / "sample.ldif").write_text(ldif())
(out_dir / "people.json").write_text(json.dumps(people, indent=2))
print(f"{len(people)} people ({sum(not p['enabled'] for p in people)} disabled)")


def slug(x):
    return x.lower().replace(" ", "-")


def structure():
    by_sam = {p["sam"]: p for p in people}
    groups = [dict(name="example-co", type="organization", displayName="Example Co")]
    ms = []
    team_of = {}

    def add(sam, team, role="member", alloc=100, primary=True):
        ms.append(dict(user=sam, team=team, role=role, allocation=alloc, primary=primary))

    add(ceo["sam"], "example-co", "lead")
    for dept in DEPTS:
        pg = f"{slug(dept)}-group"
        groups.append(dict(name=pg, type="product-group", parent="example-co",
                           displayName=f"{dept} Group"))
        head = next(p for p in people if p["title"] == f"VP {dept}")
        add(head["sam"], pg, "lead")
        for mgr in (p for p in people if p.get("sub") and p["department"] == dept):
            prod = f"{slug(dept)}-{slug(mgr['sub'])}"
            team = f"{prod}-team"
            groups.append(dict(name=prod, type="product", parent=pg,
                               displayName=f"{mgr['sub']} ({dept})"))
            groups.append(dict(name=team, type="team", parent=prod,
                               displayName=f"{mgr['sub']} Team"))
            team_of[mgr["sam"]] = team
            add(mgr["sam"], team, "lead")
    reports = [p for p in people if p["manager"] in team_of]
    unassigned = set(x["sam"] for x in rnd.sample(reports, 3))      # new joiners
    stale = [p for p in people if not p["enabled"] and p["manager"] in team_of]
    keep_stale = set(x["sam"] for x in stale[:2])                    # leavers never removed
    for p in reports:
        if p["sam"] in unassigned or (not p["enabled"] and p["sam"] not in keep_stale):
            continue
        add(p["sam"], team_of[p["manager"]])
    # shared engineers: 70/30 across two Engineering teams
    eng_teams = sorted({t for m_, t in team_of.items() if by_sam[m_]["department"] == "Engineering"})
    shared = [p for p in reports if p["enabled"] and p["sam"] not in unassigned
              and by_sam[p["manager"]]["department"] == "Engineering"]
    for p in rnd.sample(shared, 6):
        other = rnd.choice([t for t in eng_teams if t != team_of[p["manager"]]])
        for m_ in ms:
            if m_["user"] == p["sam"]:
                m_["allocation"] = 70
        add(p["sam"], other, "member", 30, False)
    return dict(groups=groups, memberships=ms)


if len(sys.argv) > 2:
    sdir = Path(sys.argv[2])
    sdir.mkdir(parents=True, exist_ok=True)
    st = structure()
    (sdir / "structure.json").write_text(json.dumps(st, indent=2))
    print(f"{len(st['groups'])} groups, {len(st['memberships'])} memberships")
