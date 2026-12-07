"""The YOLOX network, as published by Megvii under the Apache License 2.0: see NOTICE."""

from .yolo_head import YOLOXHead
from .yolo_pafpn import YOLOPAFPN
from .yolox import YOLOX

__all__ = ["YOLOX", "YOLOPAFPN", "YOLOXHead"]
