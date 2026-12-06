#!/usr/bin/env python3
"""Generate a deterministic fake company (~150 people) as LDIF + JSON.

AD-like attributes only: facts (name, mail, title, department, manager, enabled).
No team/product structure is emitted on purpose -- that is what org-manager adds.

Usage: generate_sample_org.py <out_dir>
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
