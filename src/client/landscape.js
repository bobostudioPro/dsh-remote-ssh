// A small, deterministic pixel panorama. Paint once, scale with the panel.
import { createElement as e, memo, useLayoutEffect, useRef } from './react.js'

function paint(ctx) {
  const { width, height } = ctx.canvas
  let seed = 163
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
  const rect = (color, x, y, w = 1, h = 1) => {
    ctx.fillStyle = color
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h))
  }
  const gradient = (top, bottom, ...colors) => {
    const fill = ctx.createLinearGradient(0, top, 0, bottom)
    colors.forEach((c, i) => fill.addColorStop(i / (colors.length - 1), c))
    return fill
  }
  const sun = 427
  const water = 111
  rect(gradient(0, water, '#252459', '#70458e', '#e36b95', '#ffa478', '#ffda8a'), 0, 0, width, height)
  const glow = ctx.createRadialGradient(sun, 78, 0, sun, 78, 155)
  glow.addColorStop(0, '#ffe480')
  glow.addColorStop(.34, '#ff955788')
  glow.addColorStop(1, '#ff985100')
  rect(glow, 0, 0, width, water)
  for (let i = 0; i < 200; i++) {
    const x = random() * width, y = random() * 62
    rect('#ffe9dda0', x, y)
    if (i % 17 === 0) {
      rect('#ffe6dc88', x - 1, y, 3)
      rect('#ffe6dc88', x, y - 1, 1, 3)
    }
  }
  for (let y = -23; y <= 23; y++) {
    const span = Math.round(Math.sqrt(23 ** 2 - y ** 2))
    rect(y > 8 ? '#ffe9a3' : '#fff6ca', sun - span, y + 74, span * 2 + 1)
  }
  for (let i = 0; i < 56; i++) {
    const x = random() * width, y = 22 + random() * 59
    const color = y > 56 ? '#ffad7999' : '#e77aa14d'
    for (let j = 0; j < 6; j++) {
      rect(color, x + random() * 45, y + random() * 4, random() * 42)
    }
    rect('#ffcc9966', x + 8, y + 5, random() * 60)
  }

  function pine(x, y, h, color) {
    rect(color, x, y - h, 1, h)
    for (let k = 2; k < h * .92; k++) {
      const half = Math.round(k * (.06 + .14 * random()))
      rect(color, x - half, y - h + k, half * 2 + 1)
      if (half > 2) rect(color, x - half + random() * half * 2, y - h + k, 1, 3)
    }
  }
  // Piecewise ridgelines with increasingly fine outcrops and treelines.
  function ridge(points, base, color, noise, trees = 0) {
    for (let i = 1; i < points.length; i++) {
      const [start, a] = points[i - 1], [end, b] = points[i]
      for (let x = start; x < end; x++) {
        const slope = a + (b - a) * (x - start) / (end - start)
        const y = Math.round(slope + noise * (Math.sin(x * .3) + Math.sin(x * .73) * .45 + random()))
        if (y >= base) continue
        rect(color, x, y, 1, base - y)
        if (trees && random() < .45) pine(x, y + 1, trees * random() + 2, color)
      }
    }
  }
  ridge([[0,64],[228,48],[270,78],[307,60],[349,89],[372,73],[399,93],[414,87],[435,100],[483,69],[501,82],[531,45],[600,88],[660,44]], water, gradient(65,110,'#85528d','#f3978a'), 1.6)
  ridge([[0,80],[250,62],[293,88],[321,80],[369,99],[383,95],[415,108],[452,99],[475,89],[494,92],[574,54],[660,68]], water, gradient(78,110,'#643e80','#ba6493'), 1)
  ridge([[0,70],[283,77],[337,98],[374,102],[407,112],[450,112],[528,83],[660,54]], water, gradient(87,111,'#43326c','#865087'), .7, 3)
  rect(gradient(water, height, '#ffad87','#a85d9f','#48397d'), 0, water, width, height - water)
  for (let i = 0; i < 490; i++) {
    const y = random() * (height - water)
    rect(i % 2 ? '#55377755' : '#ffb58b77', 240 + random() * 340, water + y, random() * 22)
    if (i % 5 === 0) rect('#ffdc96bc', sun + (random() - .5) * (25 + y) - 5, water + y, random() * 13)
  }
  ridge([[0,60],[266,88],[287,104],[345,111],[371,117],[390,122]], 120, '#473472', .65, 6)
  ridge([[443,131],[482,116],[506,112],[562,87],[660,78]], 127, '#34275b', .6, 6)
  ridge([[0,72],[255,90],[300,115],[360,125],[408,153]], height, '#201d49', 1.2, 11)
  ridge([[398,155],[469,136],[507,106],[527,100],[554,100],[606,80],[660,69]], height, '#191936', .9)
  for (let i = 0; i < 130; i++) {
    const x = random() * 88
    pine(566 + x, 105 - x * .27, 7 + random() * (10 + x * .53), '#191936')
    pine(299 + x, 111 + x * .45, 5 + random() * 18, '#161633')
  }
  // Fire lookout with a lit cabin, cross-bracing, antenna and service line.
  const ink = '#181631'
  for (let i = 0; i < 38; i++) {
    for (const side of [-1,1]) {
      rect(ink, 539 + side * (8 + i / 8), 68 + i, 3)
      rect(ink, 540 + side * ((i % 18) - 9), 69 + i, 2)
    }
  }
  rect(ink, 529, 86, 23, 2)
  rect(ink, 522, 66, 37, 3)
  rect(ink, 522, 61, 37)
  for (let x = 522; x < 560; x += 4) rect(ink, x, 61, 1, 6)
  rect(ink, 527, 51, 26, 15)
  for (let i = 0; i < 6; i++) rect(i < 4 ? '#ffcc78' : '#e3806a', 528 + i * 4, 53, 3, 7)
  for (let i = 0; i < 7; i++) rect(ink, 537 - i * 2, 45 + i, 6 + 4 * i, 2)
  rect(ink, 546, 27, 1, 22)
  rect(ink, 542, 35, 9)
  rect(ink, 544, 31, 5)
  rect('#ff8a70', 545, 25, 3, 2)
  for (let i = 0; i < 98; i++) rect(ink, 558 + i, 65 + 16 * Math.sin(i / 31) - i * .13)
  for (const [x, y, h] of [[510,117,25],[501,124,19],[565,108,36],[592,114,59],[627,90,70],[465,143,15],[490,143,35],[319,131,54],[341,145,37]]) {
    pine(x, y, h, ink)
  }
  for (const [x,y] of [[473,46],[485,40],[493,49]]) {
    rect(ink, x, y, 2)
    rect(ink, x + 2, y + 1, 2)
    rect(ink, x + 4, y, 2)
  }
}

export const Landscape = memo(function Landscape() {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const context = ref.current.getContext('2d')
    if (context) paint(context)
  }, [])
  return e('canvas', { ref, className: 'lssh-landscape', width: 640, height: 152, 'aria-hidden': true })
})
