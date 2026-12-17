import io
import re
from datetime import datetime
from typing import List, Optional
import fitz
import httpx
import pytesseract
from bs4 import BeautifulSoup
from fastapi import FastAPI, File, HTTPException, UploadFile
from PIL import Image, ImageOps
from pydantic import BaseModel

app = FastAPI(title="SmartCart Doc Parser")


class ParsedItem(BaseModel):
    barcode_or_code: Optional[str] = None
    raw_description: str
    quantity: float
    unit: str
    unit_price: float
    total_price: float


class ParsedReceipt(BaseModel):
    source_type: str
    access_key: Optional[str] = None
    store_cnpj: Optional[str] = None
    store_name: str
    issued_at: str
    total_amount: float
    items: List[ParsedItem]
    raw_text_preview: Optional[str] = None


class QRRequest(BaseModel):
    qr_url: str


def normalize_number(val: str) -> float:
    cleaned = re.sub(r"[^\d,.]", "", val).replace(".", "").replace(",", ".")
    try:
        return float(cleaned)
    except ValueError:
        return 0.0


def extract_access_key(text: str) -> Optional[str]:
    digits = re.sub(r"\D", "", text)
    match = re.search(r"\d{44}", digits)
    return match.group(0) if match else None


def parse_cupom_text_lines(text: str) -> List[ParsedItem]:
    items: List[ParsedItem] = []
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]

    pattern = re.compile(
        r"(?:(?P<code>\d{6,14})\s+)?"
        r"(?P<desc>[A-ZÀ-Ú0-9\s\.\-\/]{4,45}?)\s+"
        r"(?P<qty>\d+(?:[.,]\d+)?)\s*"
        r"(?P<unit>KG|G|ML|L|UN|CX|PCT|FD)\s*[xX\*]?\s*"
        r"(?P<unit_price>\d+[.,]\d{2})\s+"
        r"(?P<total>\d+[.,]\d{2})",
        re.IGNORECASE,
    )

    for line in lines:
        m = pattern.search(line)
        if m:
            items.append(
                ParsedItem(
                    barcode_or_code=m.group("code"),
                    raw_description=m.group("desc").strip().upper(),
                    quantity=normalize_number(m.group("qty")),
                    unit=m.group("unit").upper(),
                    unit_price=normalize_number(m.group("unit_price")),
                    total_price=normalize_number(m.group("total")),
                )
            )
    return items


@app.post("/parse/qrcode", response_model=ParsedReceipt)
async def parse_qrcode(payload: QRRequest):
    if not payload.qr_url.startswith("http"):
        raise HTTPException(status_code=400, detail="URL de QR Code inválida")

    access_key = extract_access_key(payload.qr_url)

    async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
        resp = await client.get(
            payload.qr_url,
            headers={"User-Agent": "Mozilla/5.0 (Linux; Android 14) Chrome/131.0"},
        )
        if resp.status_code != 200:
            raise HTTPException(status_code=502, detail="Portal SEFAZ indisponível no momento")

    soup = BeautifulSoup(resp.text, "html.parser")
    full_text = soup.get_text("\n", strip=True)

    cnpj_match = re.search(r"\d{2}\.\d{3}\.\d{3}/\d{4}-\d{2}", full_text)
    store_cnpj = re.sub(r"\D", "", cnpj_match.group(0)) if cnpj_match else None

    lines = [ln for ln in full_text.splitlines() if ln.strip()]
    store_name = lines[0][:80] if lines else "Estabelecimento NFC-e"

    items: List[ParsedItem] = []
    for row in soup.select("table tr"):
        cols = [c.get_text(" ", strip=True) for c in row.find_all("td")]
        row_text = " ".join(cols)
        items.extend(parse_cupom_text_lines(row_text))

    if not items:
        items = parse_cupom_text_lines(full_text)

    total = round(sum(i.total_price for i in items), 2)

    return ParsedReceipt(
        source_type="QR_CODE",
        access_key=access_key,
        store_cnpj=store_cnpj,
        store_name=store_name,
        issued_at=datetime.utcnow().isoformat(),
        total_amount=total,
        items=items,
        raw_text_preview=full_text[:1200],
    )


@app.post("/parse/document", response_model=ParsedReceipt)
async def parse_document(file: UploadFile = File(...)):
    content = await file.read()
    filename = (file.filename or "").lower()
    extracted_text = ""

    if filename.endswith(".pdf"):
        doc = fitz.open(stream=content, filetype="pdf")
        for page in doc:
            page_text = page.get_text("text")
            if len(page_text.strip()) > 40:
                extracted_text += page_text + "\n"
            else:
                pix = page.get_pixmap(dpi=300)
                img = Image.open(io.BytesIO(pix.tobytes("png")))
                gray = ImageOps.autocontrast(ImageOps.grayscale(img))
                extracted_text += pytesseract.image_to_string(gray, lang="por") + "\n"
    else:
        img = Image.open(io.BytesIO(content))
        gray = ImageOps.autocontrast(ImageOps.grayscale(img))
        extracted_text = pytesseract.image_to_string(gray, lang="por")

    access_key = extract_access_key(extracted_text)
    cnpj_match = re.search(r"\d{2}\.\d{3}\.\d{3}/\d{4}-\d{2}", extracted_text)
    store_cnpj = re.sub(r"\D", "", cnpj_match.group(0)) if cnpj_match else None

    lines = [ln.strip() for ln in extracted_text.splitlines() if ln.strip()]
    store_name = lines[0][:80] if lines else "Estabelecimento (OCR)"
    items = parse_cupom_text_lines(extracted_text)
    total = round(sum(i.total_price for i in items), 2)

    return ParsedReceipt(
        source_type="PDF_OCR",
        access_key=access_key,
        store_cnpj=store_cnpj,
        store_name=store_name,
        issued_at=datetime.utcnow().isoformat(),
        total_amount=total,
        items=items,
        raw_text_preview=extracted_text[:1200],
    )   