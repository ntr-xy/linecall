# YOLOX-m (exps/default/yolox_m.py) with a 640x320 (width x height) input. The ROI is scaled to fit and placed
# top-left, so for any ROI at least 2:1 wide it is seen at the same scale as by the 640x640 model. See RESULTS.md.

from yolox.exp import Exp as YoloxExp


class Exp(YoloxExp):
    def __init__(self):
        super().__init__()
        self.depth = 0.67
        self.width = 0.75
        self.test_size = (320, 640)  # (height, width)
