"""Overlap (the spray lines on the vamp lying over one another) with a YOLO-cls model on the top camera's picture
(backend/models/overlap_cls/best.pt, trained in train/overlap on the PC, train/overlap_mac on the Mac Studio).

The model judges only ok / overlap: no place, no mm, no type. It sees what it was trained on (train/overlap/
05_make_dataset.py, keep the two the same): the shoe mask of the segmentation model (imgsz 960, conf 0.5, retina
masks), the zone Z0..Z1 of the mask's height from the toe, a fixed CROP x CROP px window of the full 4000 x 3000 picture
centred on the zone (the same scale for every shoe: the line spacing in px is what tells a narrow overlap), the
background and the rows outside the zone painted grey. A set is OVERLAP when p(overlap) >= ON_PREDICT_OVERLAP_THR.

Needs the packages of backend/predict/requirements.txt, like engine.py."""

import time

import numpy as np

from . import engine

Z0, Z1 = 0.08, 0.52      # the zone, parts of the shoe mask's height from the toe (the top of the picture)
CROP = 1024              # px of the full picture
GREY = 114
SEG_IMGSZ, SEG_CONF = 960, 0.5   # the shoe mask as in training (not the worker's ON_PREDICT_SEG_* values)


def load(model_path, device="auto"):
    """The classifier, loaded once (engine.load), with a first prediction (it is slow). Returns (model, device,
    index of the class "overlap")."""
    model, used = engine.load(model_path, device)
    idx = [i for i, n in model.names.items() if n == "overlap"]
    if not idx:
        raise ValueError(f"no class 'overlap' in {model_path} ({model.names})")
    model.predict(np.full((64, 64, 3), GREY, np.uint8), imgsz=64, device=_dev(used), verbose=False)
    return model, used, idx[0]


def _dev(device):
    return "cuda:0" if device == "0" else device


def shoe_mask(seg_model, device, image):
    """The shoe mask (bool, the picture's size) of the most certain shoe, or None."""
    r = seg_model.predict(image, imgsz=SEG_IMGSZ, conf=SEG_CONF, device=_dev(device), verbose=False, retina_masks=True)[0]
    if r.masks is None or not len(r.masks):
        return None
    return r.masks.data[int(r.boxes.conf.argmax())].cpu().numpy() > 0.5


def zone_crop(image, mask):
    """(the CROP x CROP picture the model sees, [x0, y0, x1, y1] of the window and of the zone (the shoe's width in
    it) in px, whether the zone is wider or taller than the window)."""
    ys = np.where(mask.any(1))[0]
    top, bot = ys[0], ys[-1]
    ya, yb = int(top + Z0 * (bot - top)), int(top + Z1 * (bot - top))
    keep = mask.copy()
    keep[:ya] = False
    keep[yb:] = False
    xs = np.where(keep.any(0))[0]
    cx, cy = (xs[0] + xs[-1]) // 2, (ya + yb) // 2
    out = np.full((CROP, CROP, 3), GREY, np.uint8)
    x0, y0 = cx - CROP // 2, cy - CROP // 2
    sx0, sy0 = max(0, x0), max(0, y0)
    sx1, sy1 = min(image.shape[1], x0 + CROP), min(image.shape[0], y0 + CROP)
    part = image[sy0:sy1, sx0:sx1].copy()
    part[~keep[sy0:sy1, sx0:sx1]] = GREY
    out[sy0 - y0:sy1 - y0, sx0 - x0:sx1 - x0] = part
    cut = bool((xs[-1] - xs[0] > CROP) or (yb - ya > CROP))
    return out, [int(x0), int(y0), int(x0 + CROP), int(y0 + CROP)], [int(xs[0]), ya, int(xs[-1]) + 1, yb], cut


def predict(cls, seg_model, seg_device, image, imgsz, thr):
    """p(overlap) of one top picture (BGR, the full picture as saved). cls: (model, device, overlap index) of load().
    -> {"p", "defect", "window": [x0, y0, x1, y1] fractions of the picture (what the model
    saw, may lie partly outside it), "zone": [x0, y0, x1, y1] fractions (the part of the shoe it judged), "cut", "ms"}
    or {"status": "no shoe", "defect": None, "ms"} when no shoe was found."""
    started = time.perf_counter()
    model, device, ov = cls
    mask = shoe_mask(seg_model, seg_device, image)
    if mask is None or not mask.any():
        return {"status": "no shoe", "defect": None, "ms": round((time.perf_counter() - started) * 1000)}
    crop, win, zone, cut = zone_crop(image, mask)
    r = model.predict(crop, imgsz=imgsz, device=_dev(device), verbose=False)[0]
    p = round(float(r.probs.data[ov]), 4)
    h, w = image.shape[:2]
    return {"status": "ok", "p": p, "defect": p >= thr,
            "window": [round(win[0] / w, 4), round(win[1] / h, 4), round(win[2] / w, 4), round(win[3] / h, 4)],
            "zone": [round(zone[0] / w, 4), round(zone[1] / h, 4), round(zone[2] / w, 4), round(zone[3] / h, 4)], "cut": cut,
            "ms": round((time.perf_counter() - started) * 1000)}
