from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncIterator


NAME_PATTERNS = (
    re.compile(r"\bmy name is\s+([A-Za-z][A-Za-z'-]*(?:\s+[A-Za-z][A-Za-z'-]*){0,2})", re.I),
    re.compile(r"\bcall me\s+([A-Za-z][A-Za-z'-]*(?:\s+[A-Za-z][A-Za-z'-]*){0,2})", re.I),
    re.compile(r"(?:ฉันชื่อ|ผมชื่อ|หนูชื่อ|ชื่อฉันคือ)\s*([ก-๙]+(?:\s+[ก-๙]+){0,2})"),
)
NAME_STOP_WORDS = {"and", "but", "i", "you", "please", "from", "what", "my"}


def _remembered_name(history: list[tuple[str, str]]) -> str | None:
    for role, content in reversed(history[:-1]):
        if role != "user":
            continue
        for pattern in NAME_PATTERNS:
            match = pattern.search(content)
            if not match:
                continue
            name = match.group(1).strip().rstrip(".,!?;:")
            if name.lower().split()[0] in NAME_STOP_WORDS:
                continue
            return name
    return None


def _response(history: list[tuple[str, str]]) -> str:
    current = history[-1][1].strip() if history else ""
    lower = current.lower()
    is_thai = bool(re.search(r"[\u0E00-\u0E7F]", current))

    if re.search(r"\b(what(?:'s| is) my name|remember my name|what is my name)\b", lower) or re.search(
        r"(?:ฉันชื่ออะไร|ชื่อของฉัน|จำชื่อ.*ได้ไหม)", current
    ):
        name = _remembered_name(history)
        if name:
            return (
                f"คุณชื่อ{name} คุณบอกฉันไว้ก่อนหน้านี้ในบทสนทนานี้ครับ"
                if is_thai
                else f"Your name is {name}. You told me earlier in this conversation."
            )
        return (
            "ยังไม่มีชื่อของคุณในบทสนทนานี้ บอกฉันได้เลยว่าคุณอยากให้เรียกว่าอะไรครับ"
            if is_thai
            else "You haven't shared your name in this conversation yet. Tell me what you'd like me to call you."
        )

    for pattern in NAME_PATTERNS:
        match = pattern.search(current)
        if match:
            name = match.group(1).strip().rstrip(".,!?;:")
            if name.lower().split()[0] not in NAME_STOP_WORDS:
                return (
                    f"ยินดีที่ได้รู้จัก{name}ครับ ฉันจะจำชื่อนี้ไว้สำหรับบทสนทนานี้"
                    if is_thai
                    else f"Nice to meet you, {name}. I'll remember your name for this conversation."
                )

    if any(word in lower for word in ("table", "compare", "comparison", "pros and cons")) or any(
        word in current for word in ("ตาราง", "เปรียบเทียบ", "ข้อดีข้อเสีย")
    ):
        if is_thai:
            return (
                "นี่คือตารางเปรียบเทียบแนวทางทั่วไป:\n\n"
                "| แนวทาง | ข้อดี | ข้อควรพิจารณา |\n"
                "|---|---|---|\n"
                "| เริ่มจากเวอร์ชันเล็ก | ได้รับข้อเสนอแนะเร็ว | อาจต้องปรับหลายรอบ |\n"
                "| วางแผนรายละเอียดก่อน | เห็นงานและความเสี่ยงชัด | ใช้เวลาก่อนเริ่มลงมือ |\n\n"
                "บอกสองตัวเลือกที่ต้องการเปรียบเทียบ แล้วฉันจะปรับตารางให้ตรงกับโจทย์ครับ"
            )
        return (
            "Here's a quick comparison of two common approaches:\n\n"
            "| Approach | Strength | Trade-off |\n"
            "|---|---|---|\n"
            "| Start with a small version | Gets feedback sooner | May need a few iterations |\n"
            "| Plan the full version first | Clarifies dependencies | Delays the first result |\n\n"
            "Share the two options you have in mind and I'll tailor the comparison."
        )

    if any(word in lower for word in ("python", "code", "function", "script")) or any(
        word in current for word in ("โค้ด", "เขียนโปรแกรม", "ฟังก์ชัน")
    ):
        if "hello" in lower or "สวัสดี" in current:
            example = 'print("Hello, world!")'
            intro = "ตัวอย่าง Python สำหรับพิมพ์ข้อความทักทาย:\n\n" if is_thai else "Here is a small Python example:\n\n"
        else:
            example = (
                "def normalize_name(value: str) -> str:\n"
                "    \"\"\"Trim repeated spaces and capitalize each name part.\"\"\"\n"
                "    return \" \".join(part.capitalize() for part in value.split())\n\n\n"
                "print(normalize_name(\"  ada   lovelace \"))"
            )
            intro = "ตัวอย่างฟังก์ชัน Python ที่จัดช่องว่างและรูปแบบชื่อให้เรียบร้อย:\n\n" if is_thai else "Here is a small Python function that cleans up a name:\n\n"
        return f"{intro}```python\n{example}\n```"

    if not current or lower in {"hi", "hello", "hey"} or "สวัสดี" in current:
        return (
            "สวัสดีครับ ฉันช่วยอธิบายแนวคิด เขียนโค้ด เปรียบเทียบตัวเลือก หรือวางแผนเป็นขั้นตอนได้ กำลังทำอะไรอยู่ครับ?"
            if is_thai
            else "Hi! I can explain a concept, help with code, compare options, or turn a goal into steps. What are you working on?"
        )

    return (
        "เริ่มจากกำหนดผลลัพธ์ที่ต้องการและข้อจำกัดก่อน จากนั้นลองทำขั้นตอนเล็กที่สุดที่พิสูจน์แนวทางได้ แล้วตรวจผลกับตัวอย่างจริง ถ้าบอกเป้าหมายหรือบริบทเพิ่ม ฉันจะช่วยแตกเป็นขั้นตอนที่ชัดเจนได้ครับ"
        if is_thai
        else "A useful starting point is to define the outcome and constraints, then try the smallest step that can validate the approach. Check it against a real example and adjust from there. If you share a little more context, I can make the next steps specific."
    )


class DemoProvider:
    async def stream(self, history: list[tuple[str, str]]) -> AsyncIterator[str]:
        answer = _response(history)
        for start in range(0, len(answer), 24):
            await asyncio.sleep(0.008)
            yield answer[start : start + 24]
