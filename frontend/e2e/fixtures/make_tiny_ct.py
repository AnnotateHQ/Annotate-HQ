"""Make tiny-ct.nii.gz, the CT scan the end-to-end tests upload.

A made-up abdomen, not anyone's scan: air around an oval body of soft tissue,
a spine of bone at the back, a liver on the right, a spleen on the left, two
kidneys beside the spine, and lungs in the top slices. Values are Hounsfield
units, so the platform reads it as a CT (scan_service._looks_like_ct).
64 x 64 voxels of 4 mm, 40 slices of 5 mm: about 50 KB.

    python make_tiny_ct.py        (needs numpy and nibabel)
"""

import os

import nibabel as nib
import numpy as np

NX, NY, NZ = 64, 64, 40
SPACING = (4.0, 4.0, 5.0)

x, y = np.meshgrid(np.arange(NX), np.arange(NY), indexing="ij")


def ellipse(cx, cy, rx, ry):
    return ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1.0


volume = np.full((NX, NY, NZ), -1000, dtype=np.int16)
for z in range(NZ):
    s = volume[:, :, z]
    s[ellipse(32, 32, 27, 20)] = 40  # body
    s[ellipse(32, 46, 5, 5)] = 700  # spine
    s[ellipse(32, 46, 2, 2)] = 30  # spinal canal
    if z < 26:
        s[ellipse(18, 30, 9, 8)] = 60  # liver (the patient's right)
        s[ellipse(47, 30, 6, 5)] = 45  # spleen
    if 4 <= z < 20:
        s[ellipse(22, 44, 3, 4)] = 30  # kidneys
        s[ellipse(42, 44, 3, 4)] = 30
    if z >= 28:
        s[ellipse(20, 30, 9, 10)] = -800  # lungs
        s[ellipse(44, 30, 9, 10)] = -800

affine = np.diag([-SPACING[0], -SPACING[1], SPACING[2], 1.0])
image = nib.Nifti1Image(volume, affine)
image.header.set_xyzt_units("mm")
image.header.set_qform(affine, code=1)
image.header.set_sform(affine, code=1)
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tiny-ct.nii.gz")
nib.save(image, out)
print(out, os.path.getsize(out), "bytes")
