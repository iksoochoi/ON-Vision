# backend/predict: 불량 탐지 (테스트 단계)

`backend/models/defect_detection/<이름>/best.pt`로 사진을 검사합니다. 모델은 `.env`의 `ON_PREDICT_MODEL`로 고릅니다: `overspray`(기본, YOLO11s, Overspray 1클래스, 이 현장 사진으로 학습) 또는 `poc`(YOLO11l, PoC 분사/인쇄 불량 12클래스, mAP50 0.31). `run_folder.py`는 `--model`을 주지 않으면 `overspray`를 씁니다. **카메라 앱은 이 폴더를 읽지 않으므로** 수집 성능에 영향이 없습니다.

- `worker.py`: 저장된 세트를 자동으로 검사하는 **별도 프로세스**(launchd 서비스). 결과는 `captures/.predict/`에 저장되고 웹의 Predict 메뉴에 나옵니다. 라인의 새 세트는 Predict 화면의 **Predict new sets**를 체크했을 때만 예측합니다(기본 꺼짐). 설치와 설정은 [docs/predict.md](../../docs/predict.md).
- `run_folder.py`, `bench.py`: 카메라 없이 PC/Mac에서 시험하는 도구(아래).
- `engine.py`: 위 셋이 같이 쓰는 모델 로드/추론/그리기.
- `bonding_gap.py`: Bonding gap(스프레이 끝 ~ 미드솔 턱 간격) 측정. QC viewer(`train/qc_sheet`)에서 만든 것을 그대로 옮김(2026-11-24). 워커가 불량 모델 다음에 left·right 사진을 잽니다. 캠플레이트 템플릿과 보정값은 `backend/models/bonding_gap/`. QC 내보내기 폴더 전체 측정: `python -m backend.predict.bonding_gap <폴더> [--draw <출력>]`.
- `overlap.py`: Overlap 판정(YOLO-cls, `backend/models/overlap_cls/best.pt`, 2026-12-16). 워커가 bonding gap 다음에 top 사진의 갑피 구간을 ok / overlap으로 판정합니다(위치·mm 없음). 잘라내는 방식은 `train/overlap/05_make_dataset.py`와 같아야 합니다.
- `segment.py`: 신발 분할 모델(`backend/models/shoe_segmentation/best.pt`). 워커와 `run_folder.py --seg`가 사진에서 신발만 남긴 뒤(배경은 회색) 불량 모델에 넘깁니다. 배경 제거 사진을 만드는 코드는 `backend/storage/cutout.py`(웹도 같이 씀).

## 설치 (카메라 앱과 별도)
```bash
.venv/bin/python -m pip install -r backend/predict/requirements.txt   # torch도 함께 설치됨(약 1~2GB)
```
Ultralytics는 AGPL-3.0입니다. 상용 사용 전에 검토하세요.

## 폴더 검사 (PC에서 시험)
```bash
python backend/predict/run_folder.py "captures/2026-10-20 Sample" [--device auto|cpu|mps|0] [--imgsz 1280] [--conf 0.25] [--limit N] [--seg]   # --seg: 신발만 남긴(배경 회색) 사진으로 검사
```
폴더(하위 폴더 포함)는 읽기만 합니다. 결과는 `exports/predict/<폴더명>_<시각>/`(git 제외)에 박스가 그려진 사진, `results.json`, `results.csv`로 저장됩니다.

## 속도 측정 (Mac Mini에서 실행해 결과를 알려 주세요)
```bash
.venv/bin/python backend/predict/bench.py --src captures --n 5 --runs 3 --devices cpu,mps --imgsz 1280,960,640 --threads 0,2 --out bench.json
```
장치(cpu/mps), 입력 크기, torch 스레드 수별로 사진 1장 시간, 한 세트(5장) 시간, CPU 사용률(%, 코어 1개 = 100), 메모리를 표로 보여 줍니다. 신발은 약 10초마다 지나가므로 세트 시간이 그보다 충분히 짧아야 합니다.
