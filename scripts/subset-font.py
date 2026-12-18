"""Build the OFL-licensed UI subset with fonttools and brotli."""
from pathlib import Path
from fontTools import subset
from fontTools.ttLib import TTFont

web = Path(__file__).resolve().parents[1] / 'web'
directory = web / 'fonts/smiley-sans'
font = TTFont(directory / 'SmileySans-Oblique.woff2', recalcTimestamp=False)
text = ''.join(path.read_text() for path in [web / 'index.html', *web.glob('*.mjs'), web / 'startup.js'])
builder = subset.Subsetter()
builder.populate(text=text, unicodes=range(32, 127))
builder.subset(font)
names = font['name']
for record in list(names.names):
    if record.nameID in {1, 3, 4, 6, 16, 21}:
        names.setName('AlongUI-Regular' if record.nameID == 6 else 'Along UI',
                      record.nameID, record.platformID, record.platEncID, record.langID)
font.save(directory / 'AlongUI.woff2')
