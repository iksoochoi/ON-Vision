"""The bonding gap with the band model (ON_PREDICT_GAP_METHOD=model, the default since 2026-12-14): a YOLO-seg model
(backend/models/bonding_gap_seg/best.pt, trained in train/bonding_gap_seg on the lines of bonding_gap.py) finds the white
band between the end of the spray on the upper and the midsole ledge; its top and bottom edge are the two lines. The
measurement itself stays bonding_gap.py's: the ruler (the QR on the shoe, else the cam plate) and measure_lines (the
midsole fitted, slid points and the bent toe / heel left out, the gap, the length over the limit, the verdict). Only the
finding of the lines changes: about 50 ms on a GPU for a side instead of ~0.9 s of edge following (2026-12-14, PC
RTX 4060), the same verdicts within the margin (QC Bonding_gap shoes 46 of 55 found, the algorithm 47; QC OK 0).

A side where the model finds no band is measured by the algorithm as before (method "algo (no band)").
The result has the shape of bonding_gap.measure_set's (+ "method", "band_score") so that the pages draw it the same."""

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np

from backend.predict import bonding_gap as bg

LONG_SIDE = 1600      # the crop of the shoe box is scaled to this long side (as in the training: 01_make_dataset.py)
MARGIN = 0.02         # around the shoe box, of the picture
IMGSZ = 1600
CONF = 0.25
# the model's band is ~1 crop px wider than the algorithm's lines on each side (the mask takes the edge pixels): the
# top edge moved down, the bottom edge up (crop px; found on the 368 val sides of the training, 2026-12-14)
SHIFT_UP, SHIFT_MID = 1.07, -1.27
# a YOLO box is at most ~960 px wide at imgsz 1600 (reg_max 16 x stride 32 on each side of its centre), the band
# 1,200-1,500 px: the masks are not cut to their box (ultralytics does) or the band stops short of the toe and the heel
# (2026-12-15: every val box 959-960 px). Outside its box a mask was not trained: only its parts touching a box are
# kept, and the columns where the band is much thicker than inside the boxes (a blob running down: 105 mm on one side)
# are dropped (THICK_X times the median thickness in the boxes, at least THICK_ADD crop px more).
THICK_X, THICK_ADD = 2.0, 6
# the bent toe / heel found on the model's midsole line (a running mean over BEND_MM: the px steps of the line left
# out) instead of the algorithm's robust fit of it (20 mm wide, it smooths the short turn up at the heel away: the max
# there +2-3 mm, 2026-12-15)
BEND_MM = 6.0
# the band runs on round the heel corner, where the upper turns away and the band is seen wider (the max there 1-3 mm
# over the algorithm on left pictures, 2026-12-15): this much left out at both ends of the band (the algorithm: 3 mm of
# its traced line, which mostly ends before the corner). Not the bend of the upper line: a gap is the upper going up.
END_TRIM_MM = 10.0

_lock = threading.Lock()   # one prediction at a time on the GPU


def _no_crop(masks, boxes):
    return masks


def _clean(mask, boxes):
    """The band mask (not cut to its boxes, crop px) -> its parts touching a box, the too thick columns dropped."""
    n, lab = cv2.connectedComponents(mask.astype(np.uint8), connectivity=8)
    keep = set()
    for x0, y0, x1, y1 in boxes.astype(int):
        keep |= set(np.unique(lab[max(0, y0):max(0, y1), max(0, x0):max(0, x1)]).tolist())
    keep.discard(0)
    if keep:
        mask = np.isin(lab, sorted(keep))
    cols = np.where(mask.any(0))[0]
    if len(cols) < 10:
        return mask
    top = mask[:, cols].argmax(0)
    thick = mask.shape[0] - mask[::-1, cols].argmax(0) - top
    inside = np.zeros(len(cols), bool)
    for x0, _, x1, _ in boxes:
        inside |= (cols >= x0) & (cols <= x1)
    t = float(np.median(thick[inside] if inside.any() else thick))
    mask[:, cols[thick > max(THICK_X * t, t + THICK_ADD)]] = False
    return mask


def load(path, device):
    """(model, device) with a warm-up prediction (the first one is slow)."""
    from backend.predict import engine
    model, device = engine.load(path, device)
    model.predict(np.zeros((320, 480, 3), np.uint8), imgsz=IMGSZ, conf=CONF, device=_dev(device), retina_masks=True,
                  verbose=False)
    return model, device


def _dev(device):
    return "cuda:0" if device == "0" else device


def crop_box(box, W, H):
    if not box:
        box = (0.05, 0.4, 0.95, 0.95)
    x0 = max(0, int((box[0] - MARGIN) * W)); y0 = max(0, int((box[1] - MARGIN) * H))
    x1 = min(W, int((box[2] + MARGIN) * W)); y1 = min(H, int((box[3] + MARGIN) * H))
    return x0, y0, x1, y1


def band(model, device, bgr, box):
    """The band in the picture: (x, upper, midsole) per crop column (picture px), the best score; None without a band."""
    H, W = bgr.shape[:2]
    x0, y0, x1, y1 = crop_box(box, W, H)
    s = LONG_SIDE / max(x1 - x0, y1 - y0)
    crop = cv2.resize(bgr[y0:y1, x0:x1], None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    from ultralytics.utils import ops
    with _lock:   # crop_mask is swapped only while this model predicts (the other models have no masks)
        crop_mask, ops.crop_mask = ops.crop_mask, _no_crop
        try:
            pr = model.predict(crop, imgsz=IMGSZ, conf=CONF, device=_dev(device), retina_masks=True, verbose=False)[0]
        finally:
            ops.crop_mask = crop_mask
        if pr.masks is None or not len(pr.masks):
            return None
        best = int(pr.boxes.conf.argmax())   # not cut to its box, the best mask is the whole band; a second one was
        mask = (pr.masks.data[best] > 0.5).cpu().numpy()   # e.g. the floor edge under the shoe (105 mm, 2026-12-15)
        boxes = pr.boxes.xyxy[best:best + 1].cpu().numpy()
        score = float(pr.boxes.conf[best])
    if mask.shape != crop.shape[:2]:
        mask = cv2.resize(mask.astype(np.uint8), (crop.shape[1], crop.shape[0]), interpolation=cv2.INTER_NEAREST) > 0
    mask = _clean(mask, boxes)
    cols = np.where(mask.any(0))[0]
    if len(cols) < 10:
        return None
    top = mask[:, cols].argmax(0).astype(float)
    bot = (mask.shape[0] - mask[::-1, cols].argmax(0)).astype(float)
    return x0 + cols / s, y0 + (top + SHIFT_UP) / s, y0 + (bot + SHIFT_MID) / s, score


def ruler(bgr, meta, view):
    """The scale of this side as measure_set takes it: the QR on the shoe seen by this camera, else the cam plate.
    {"qr_px", "mm_per_px", "scale", ...} or {"status": "none", "why"}."""
    H, W = bgr.shape[:2]
    qv, pts = bg.qr_of(meta)
    if qv == view and pts is not None and pts[:, 1].mean() >= bg.MIN_QR_Y:
        q = pts * [W, H]
        side = float(np.mean([np.linalg.norm(q[i] - q[(i + 1) % 4]) for i in range(4)]))
        if side >= 20:
            return {"qr_px": round(side, 1), "mm_per_px": round(bg.QR_MM / side, 4), "scale": "qr",
                    "qr": (q / [W, H]).round(5).tolist()}
    no_qr = ("no QR position in the json" if qv is None else f"the QR was read by the {qv} camera" if qv not in bg.SIDES
             else "the QR label is on the last, not on the shoe" if pts is not None and pts[:, 1].mean() < bg.MIN_QR_Y
             else "the QR is on the other side")
    on_last = qv == view and pts is not None and pts[:, 1].mean() < bg.MIN_QR_Y
    plate = bg.plate_scale(bgr, view, pts if on_last else None)
    if not plate.get("mm_per_px"):
        return {"status": "none", "view": view, "why": f"{no_qr}; {plate['why']}", "plate": plate}
    out = {"qr_px": round(bg.QR_MM / plate["mm_per_px"], 1), "mm_per_px": plate["mm_per_px"], "scale": "plate",
           "no_qr": no_qr, "plate": plate}
    if plate.get("weak"):
        out["check"] = f"the cam plate found weakly (match {plate['score']:.2f}): the scale may be up to ~10% off"
    return out


def _read(js, meta, view, pics):
    jpg = Path(pics[view]) if pics and pics.get(view) else Path(js).with_name(f"{Path(js).stem}_{view}.jpg")
    bgr = cv2.imdecode(np.fromfile(str(jpg), np.uint8), cv2.IMREAD_COLOR) if jpg.exists() else None
    box = (((meta.get("views") or {}).get(view) or {}).get("pick") or {}).get("shoe", {}).get("box")
    return bgr, box


def measure_lines(bgr, box, view, found_band, rule, limit):
    """One side: the model's lines (band()) measured by bonding_gap.measure_lines; None = nothing to measure."""
    x, up, mid, score = found_band
    H, W = bgr.shape[:2]
    colw = max(2, int(rule["qr_px"] / 30))           # the columns of the algorithm: every QR side / 30 px
    xs = np.arange(x[0], x[-1] + 1, colw)
    near = np.abs(x[np.clip(np.searchsorted(x, xs), 0, len(x) - 1)] - xs) <= colw   # a band column close by
    r, g = np.interp(xs, x, up), np.interp(xs, x, mid)
    gray, channel = bg.edge_image(bgr, box)
    local = {"view": view, "size": [W, H], "status": "ok", "limit_mm": limit,
             **{k: v for k, v in rule.items() if k != "status"}}
    k = max(3, int(round(BEND_MM / rule["mm_per_px"] / colw)) | 1)
    bend = np.array([np.mean(g[max(0, i - k // 2):i + k // 2 + 1]) for i in range(len(g))])
    res = bg.measure_lines(gray, view, local, xs, r, g, near & (g > r), limit, bend=bend,
                           end_trim_mm=END_TRIM_MM)
    if res.get("mode") != "full":
        return None
    res.update(method="model", band_score=round(score, 3), channel=channel)
    return bg.drop_lines(res)


def measure_both(js, meta, model, device, limit=bg.LIMIT_MM, pics=None):
    """Both sides: {"left": result, "right": result}. The rulers (the cam plate search: most of the time, ~0.7 s a side
    on the PC) run in two threads while the model finds the bands on the GPU, one side after the other; a side without
    a band is measured by the algorithm (measure_set)."""
    started = time.perf_counter()
    out, fallback = {}, []
    with ThreadPoolExecutor(len(bg.SIDES)) as ex:
        pics_ = dict(zip(bg.SIDES, ex.map(lambda v: _read(js, meta, v, pics), bg.SIDES)))
        rulers = {v: ex.submit(ruler, pics_[v][0], meta, v) for v in bg.SIDES if pics_[v][0] is not None}
        bands = {v: band(model, device, *pics_[v]) for v in rulers}   # the GPU, meanwhile
        for v in bg.SIDES:
            bgr, box = pics_[v]
            if bgr is None:
                out[v] = {"status": "fail", "view": v, "why": f"no {v} picture", "method": "model"}
                continue
            rule = rulers[v].result()
            if rule.get("status") == "none":
                out[v] = dict(rule, method="model")
                continue
            r = measure_lines(bgr, box, v, bands[v], rule, limit) if bands[v] is not None else None
            if r is None:
                fallback.append(v)
            else:
                out[v] = r
    for v in fallback:   # no band found by the model: the algorithm as before
        out[v] = dict(bg.measure_set(js, limit, view=v, pics=pics), method="algo (no band)")
    for r in out.values():
        r.setdefault("ms", round((time.perf_counter() - started) * 1000))
    return {v: out[v] for v in bg.SIDES}
