"""Pictures with the boxes of a defect detection drawn on them (shared by predict_export.py and cli/predict_report.py;
it does not import the sample store, so a script can use it without starting the app's index)."""

import cv2
import numpy as np

RED, GREEN, GREY = (40, 40, 255), (90, 200, 60), (170, 170, 170)


def read_picture(path):
    """The picture as an array (also from a path with non-ASCII characters), or None."""
    try:
        return cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
    except OSError:
        return None


YELLOW = (10, 214, 255)
ORANGE = (28, 159, 255)


def draw_gap(out, gap, thick, scale):
    """The bonding gap of this camera (result["gap"]["views"][camera]) as on the Predict page: only the parts over the
    limit, each with its end of the spray (red) and midsole ledge (green), filled red (see-through) on a BONDING GAP
    camera and orange when not (over the limit along less than over_min_mm: suspect), the largest gap (yellow) and its
    value. A camera with no part over the limit draws nothing (the whole lines stay in the result: QC viewer)."""
    runs = (gap or {}).get("over") or []
    if not runs or not gap.get("upper") or not gap.get("midsole"):
        return out
    h, w = out.shape[:2]
    P = lambda pts: (np.array(pts, dtype=float).reshape(-1, 2) * [w, h]).astype(np.int32)
    fill = RED if gap.get("defect") else ORANGE
    layer = out.copy()
    for run in runs:
        cv2.fillPoly(layer, [P([(x, yr) for x, yr, _ in run] + [(x, yg) for x, _, yg in reversed(run)])], fill)
    out = cv2.addWeighted(layer, 0.45, out, 0.55, 0)
    for run in runs:
        cv2.polylines(out, [P([(x, yr) for x, yr, _ in run])], False, RED, thick)
        cv2.polylines(out, [P([(x, yg) for x, _, yg in run])], False, GREEN, thick)
    if gap.get("max_line"):
        (xa, ya), (xb, yb) = P(gap["max_line"])
        cv2.line(out, (int(xa), int(ya)), (int(xb), int(yb)), YELLOW, thick + 1)
    if gap.get("max_mm") is not None:
        x, y = P([gap.get("max_at") or gap["upper"][0]])[0]
        label = (f"gap {gap['max_mm']:.1f} mm" + (f", over {gap['over_mm']:.0f} mm" if gap.get("over_mm") else "")
                 + (" BONDING GAP" if gap.get("defect") else ""))
        (tw, th), base = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, scale, max(1, thick - 1))
        x0, y0 = max(0, min(int(x) - tw // 2, w - tw - 8)), min(h - th - base - 4, int(y) + 3 * th)
        cv2.rectangle(out, (x0, y0), (x0 + tw + 8, y0 + th + base + 4), fill, -1)
        cv2.putText(out, label, (x0 + 4, y0 + th + 1), cv2.FONT_HERSHEY_SIMPLEX, scale, (0, 0, 0), max(1, thick - 1), cv2.LINE_AA)
    return out


def draw_overlap(out, overlap, thick, scale):
    """An overlap defect of this camera (result["overlap"], the Overlap model) as on the Predict page: the zone it judged
    (dashed red) and "Overlap p". Nothing when it is not a defect (p stays in result.json)."""
    if not overlap or not overlap.get("defect") or not overlap.get("zone"):
        return out
    h, w = out.shape[:2]
    x0, y0, x1, y1 = (int(overlap["zone"][0] * w), int(overlap["zone"][1] * h), int(overlap["zone"][2] * w), int(overlap["zone"][3] * h))
    dash = max(12, w // 120)
    for x in range(x0, x1, 2 * dash):
        for y in (y0, y1):
            cv2.line(out, (x, y), (min(x + dash, x1), y), RED, thick)
    for y in range(y0, y1, 2 * dash):
        for x in (x0, x1):
            cv2.line(out, (x, y), (x, min(y + dash, y1)), RED, thick)
    label = f"Overlap {overlap['p']:.2f}" if overlap.get("p") is not None else "Overlap"
    (tw, th), base = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, scale, max(1, thick - 1))
    top = min(max(y0 + 4, 0), h - th - base - 4)
    cv2.rectangle(out, (x0 + 4, top), (x0 + tw + 12, top + th + base + 4), RED, -1)
    cv2.putText(out, label, (x0 + 8, top + th + 1), cv2.FONT_HERSHEY_SIMPLEX, scale, (0, 0, 0), max(1, thick - 1), cv2.LINE_AA)
    return out


def draw(image, detections, corrected, ok_classes, max_side, gap=None, overlap=None):
    """The picture with the boxes drawn (a copy), scaled down to max_side (0 = as it is). detections: [{"class",
    "conf", "box": fractions, "ctx": {"counted", "reasons"}}]. gap: the bonding gap of this camera, overlap: the overlap
    when this is its camera (both drawn first)."""
    out = image.copy()
    h, w = out.shape[:2]
    thick = max(2, round(w / 700))
    scale = max(0.7, w / 1800)
    out = draw_gap(out, gap, thick, scale)
    out = draw_overlap(out, overlap, thick, scale)
    for d in detections:
        x0, y0, x1, y1 = (int(d["box"][0] * w), int(d["box"][1] * h), int(d["box"][2] * w), int(d["box"][3] * h))
        ctx = d.get("ctx") or {}
        left = corrected and ctx.get("counted") is False
        color = GREY if left else (GREEN if d["class"] in ok_classes else RED)
        t = max(1, thick // 3) if left else thick
        label = f"{d['class']} {d['conf']:.2f}" + (" - " + ", ".join(ctx.get("reasons") or []) if left and ctx.get("reasons") else "")
        cv2.rectangle(out, (x0, y0), (x1, y1), color, t)
        (tw, th), base = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, scale, max(1, t - 1))
        top = max(y0 - th - base - 4, 0)
        cv2.rectangle(out, (x0, top), (x0 + tw + 8, top + th + base + 4), color, -1)
        cv2.putText(out, label, (x0 + 4, top + th + 1), cv2.FONT_HERSHEY_SIMPLEX, scale, (0, 0, 0), max(1, t - 1), cv2.LINE_AA)
    if max_side and max(h, w) > max_side:
        k = max_side / max(h, w)
        out = cv2.resize(out, (round(w * k), round(h * k)), interpolation=cv2.INTER_AREA)
    return out


def write_jpg(path, image):
    ok, buf = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 92])
    if not ok:
        raise RuntimeError(f"encode failed: {path}")
    path.write_bytes(buf.tobytes())
