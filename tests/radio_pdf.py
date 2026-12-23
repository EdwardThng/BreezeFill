"""A synthetic fillable PDF with real radio groups, built at test time.

Two groups, because insurer PDFs come both ways: `Radio_Referral` exports its
options under their own wording (/No, /Yes), and `Radio_Onset` under the
meaningless names form editors generate (/Choice1, /Choice2), so the option
text has to come from the printed words beside each button.
"""

import io

from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas


def radio_form_pdf() -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4)
    form = c.acroForm
    _, h = A4

    c.drawString(60, h - 80, "Diagnosis")
    form.textfield(name="Text_Diagnosis", x=60, y=h - 110, width=300, height=20)

    c.drawString(60, h - 150, "Did the patient come with a referral letter?")
    for i, value in enumerate(("No", "Yes")):
        form.radio(name="Radio_Referral", value=value, selected=False, x=60 + i * 90, y=h - 180, size=12)
        c.drawString(78 + i * 90, h - 178, value)

    c.drawString(60, h - 220, "Onset of symptoms")
    for i, (value, caption) in enumerate((("Choice1", "By date"), ("Choice2", "By duration"))):
        form.radio(name="Radio_Onset", value=value, selected=False, x=60 + i * 120, y=h - 250, size=12)
        c.drawString(78 + i * 120, h - 248, caption)

    c.save()
    return buf.getvalue()
