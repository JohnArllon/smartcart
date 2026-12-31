import io
import re
from datetime import datetime, timezone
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
    """Converte strings numéricas em formato BR (ex.: '1.234,56' ou '13,90') para float."""
    cleaned = re.sub(r"[^\d,.]", "", val).replace(".", "").replace(",", ".")
    try:
        return float(cleaned)
    except ValueError:
        return 0.0


def normalize_ocr_price(val: str) -> float:
    """Corrige separadores decimais trocados por ':' no OCR (ex.: '13:08' -> 13.08)."""
    fixed = re.sub(r":(?=\d{2}\b)", ",", val.strip())
    return normalize_number(fixed)


def normalize_qty(val: str) -> float:
    """Normaliza quantidades em formato BR (ex.: '1.000' -> 1.0, '2,000' -> 2.0, '1,006' -> 1.006)."""
    cleaned = re.sub(r"[^\d,.]", "", val.strip())
    if not cleaned:
        return 1.0
    if re.fullmatch(r"1\.000", cleaned):
        return 1.0
    if re.fullmatch(r"\d+\.[0]{3}", cleaned):
        return float(cleaned.split(".")[0])
    if re.fullmatch(r"\d{1,2}\.\d{3}", cleaned):
        return float(cleaned.replace(".", ""))
    return normalize_number(cleaned)


def extract_access_key(text: str) -> Optional[str]:
    """Extrai a chave de acesso de 44 dígitos da NF-e/NFC-e quando presente."""
    digits = re.sub(r"\D", "", text)
    match = re.search(r"\d{44}", digits)
    return match.group(0) if match else None


def extract_cnpj(text: str) -> Optional[str]:
    """Extrai CNPJ formatado ou tenta recuperar 14 dígitos próximos ao marcador CNPJ no OCR."""
    formatted = re.search(r"\d{2}\.\d{3}\.\d{3}/\d{4}-\d{2}", text)
    if formatted:
        return re.sub(r"\D", "", formatted.group(0))

    near_label = re.search(r"CNPJ[^\d]{0,12}([\d\.\s/\-]{14,22})", text, re.IGNORECASE)
    if near_label:
        digits = re.sub(r"\D", "", near_label.group(1))
        if len(digits) == 14:
            return digits
    return None


def extract_issued_at(text: str) -> str:
    """Extrai data/hora do cupom (ex.: 'DATA: 02/10/2026 - 19:57'), com fallback para UTC atual."""
    date_match = re.search(
        r"DATA:\s*(\d{2}/\d{2}/\d{4})(?:\s*-\s*(\d{2}:\d{2}))?",
        text,
        re.IGNORECASE,
    )
    if date_match:
        dt_str = f"{date_match.group(1)} {date_match.group(2) or '00:00'}"
        try:
            return datetime.strptime(dt_str, "%d/%m/%Y %H:%M").isoformat()
        except ValueError:
            pass
    return datetime.now(timezone.utc).isoformat()


def extract_footer_total(text: str) -> Optional[float]:
    """Tenta ler VALOR TOTAL ou VALOR À PAGAR no rodapé do cupom como fallback."""
    patterns = [
        r"VALOR\s*(?:A|À)\s*PAGAR[^\d]{0,12}(\d+[.,:]\d{2})",
        r"VALOR\s*TOTAL[^\d]{0,12}(\d+[.,:]\d{2})",
    ]
    for pat in patterns:
        match = re.search(pat, text, re.IGNORECASE)
        if match:
            value = normalize_ocr_price(match.group(1))
            if value > 0:
                return value
    return None


def parse_cupom_text_lines(text: str) -> List[ParsedItem]:
    """Extrai itens de NFC-e (HTML, PDF nativo ou OCR em blocos de duas linhas)."""
    items: List[ParsedItem] = []
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines() if ln.strip()]

    # Aceita variações comuns de multiplicador/ruído em cupons térmicos com --psm 6.
    line_qty_price = re.compile(
        r"(?P<qty>\d+[.,]\d{2,3})\)?\s+"
        r"(?P<unit>[A-Za-zÀ-ÿ]{1,4})\s+"
        r"[xX*aA«à]\s*"
        r"(?P<unit_price>[\dltIl][.,:]\d{2})\.?\s+"
        r"(?P<total>\d+[.,:]\d{2})"
    )
    header_item = re.compile(
        r"^(?:\d{2,3}|[A-Za-z]{2,3})\s+(?P<code>[A-Za-z0-9]{6,16})\s+(?P<desc>.+)$"
    )

    for idx, line in enumerate(lines):
        # Ignora linhas de desconto, totais e rodapé para não gerarem itens falsos.
        lower = line.lower()
        if lower.startswith((
            "desconto",
            "besconto",
            "valor total",
            "valor à pagar",
            "valor a pagar",
            "forma de pagamento",
        )):
            continue

        m = line_qty_price.search(line)
        if not m:
            continue

        # Em cupons OCR (como Assaí), o código e a descrição costumam vir na linha anterior.
        prev_line = lines[idx - 1] if idx > 0 else ""
        hm = header_item.match(prev_line)
        code = hm.group("code") if hm else None
        desc = hm.group("desc").upper() if hm else prev_line.upper()

        # Mantém apenas códigos majoritariamente numéricos (EAN/código interno).
        if code and not re.fullmatch(r"\d{6,14}", code):
            code = None

        # Limpa resíduos comuns de OCR colados no início da descrição.
        desc = re.sub(r"^(?:UDO\s+)?[A-Za-z0-9\]]{6,16}\]\s*", "", desc).strip()
        desc = re.sub(r"^(?:\d{2,3}\s+)?[A-Za-z0-9\]]{6,16}\s+", "", desc).strip()

        # Remove códigos de sequência corrompidos pelo OCR (ex.: "D01 ", "DUZ ", "UG! ").
        desc = re.sub(r"^(?:D01|DUZ|UG!)\s+[A-Za-z0-9/\]]{6,16}\s+", "", desc).strip()

        qty = normalize_qty(m.group("qty"))
        raw_unit_price = m.group("unit_price").translate(
            str.maketrans({"l": "1", "I": "1", "t": "7"})
        )
        unit_price = normalize_ocr_price(raw_unit_price)
        total_price = normalize_ocr_price(m.group("total"))
        unit = m.group("unit").upper()

        # Normaliza siglas comuns de impressora térmica lidas incorretamente.
        if unit in {"LA", "LFT", "PÉ", "PE"}:
            unit = "UN"

        # Guarda de sanidade: evita que ponto/vírgula trocado no OCR inflacione o total do item.
        expected_total = round(qty * unit_price, 2)
        if expected_total > 0 and total_price > expected_total * 2.5:
            total_price = expected_total

        items.append(
            ParsedItem(
                barcode_or_code=code,
                raw_description=desc or "ITEM OCR",
                quantity=qty,
                unit=unit,
                unit_price=unit_price,
                total_price=total_price,
            )
        )

    return items


@app.post("/parse/qrcode", response_model=ParsedReceipt)
async def parse_qrcode(payload: QRRequest):
    """Consulta a URL da NFC-e na SEFAZ e extrai cabeçalho e itens do HTML."""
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

    store_cnpj = extract_cnpj(full_text)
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
    issued_at = extract_issued_at(full_text)

    return ParsedReceipt(
        source_type="QR_CODE",
        access_key=access_key,
        store_cnpj=store_cnpj,
        store_name=store_name,
        issued_at=issued_at,
        total_amount=total,
        items=items,
        raw_text_preview=full_text[:1200],
    )


@app.post("/parse/document", response_model=ParsedReceipt)
async def parse_document(file: UploadFile = File(...)):
    """Extrai dados de PDF (texto nativo ou OCR) e imagens de cupom fiscal."""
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
                # 400 DPI + --psm 6 para bloco uniforme de cupom escaneado.
                pix = page.get_pixmap(dpi=400)
                img = Image.open(io.BytesIO(pix.tobytes("png")))
                gray = ImageOps.autocontrast(ImageOps.grayscale(img))
                extracted_text += (
                    pytesseract.image_to_string(gray, lang="por", config="--psm 6") + "\n"
                )
    else:
        img = Image.open(io.BytesIO(content))
        gray = ImageOps.autocontrast(ImageOps.grayscale(img))
        extracted_text = pytesseract.image_to_string(gray, lang="por", config="--psm 6")

    access_key = extract_access_key(extracted_text)
    store_cnpj = extract_cnpj(extracted_text)
    issued_at = extract_issued_at(extracted_text)

    lines = [ln.strip() for ln in extracted_text.splitlines() if ln.strip()]
    store_name = lines[0][:80] if lines else "Estabelecimento (OCR)"
    items = parse_cupom_text_lines(extracted_text)

    footer_total = extract_footer_total(extracted_text)
    items_total = round(sum(i.total_price for i in items), 2)

    # Usa o total dos itens quando houver itens; se o OCR perder itens, cai para o rodapé.
    if items_total > 0:
        total = items_total
    elif footer_total is not None:
        total = footer_total
    else:
        total = 0.0

    return ParsedReceipt(
        source_type="PDF_OCR",
        access_key=access_key,
        store_cnpj=store_cnpj,
        store_name=store_name,
        issued_at=issued_at,
        total_amount=total,
        items=items,
        raw_text_preview=extracted_text[:1200],
    )