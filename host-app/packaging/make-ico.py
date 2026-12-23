"""Wrap a 256x256 PNG in a Windows .ico (PNG-compressed entry; no image library needed)."""
import struct, sys
png = open(sys.argv[1], 'rb').read()
assert png[:8] == b'\x89PNG\r\n\x1a\n'
w, h = struct.unpack('>II', png[16:24])
assert (w, h) == (256, 256), (w, h)
hdr = struct.pack('<HHH', 0, 1, 1)
entry = struct.pack('<BBBBHHII', 0, 0, 0, 0, 1, 32, len(png), 6 + 16)   # 0 = 256 px
open(sys.argv[2], 'wb').write(hdr + entry + png)
