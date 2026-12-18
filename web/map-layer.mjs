export function createBasemap(url, options) {
  const RetainedTiles = L.TileLayer.extend({
    getEvents() {
      const events = L.TileLayer.prototype.getEvents.call(this);
      // Leaflet setView resets every frame; native tile pruning retains loaded fallback levels.
      delete events.viewprereset;
      return events;
    }
  });
  return new RetainedTiles(url, options);
}

const referenceZoom = 16;
const heatColors = ['#148da2', '#22b891', '#f5c03d', '#ff792f', '#df3047'];
function heatBand(count, peak) {
  return peak <= 1 ? 0 : Math.round(4 * Math.log(count) / Math.log(peak));
}

function projectRoutes(map, tracks) {
  const paths = [];
  for (const track of tracks) for (const path of track.paths) {
    if (!path.length) continue;
    const points = path.map(point => map.project(point, referenceZoom));
    paths.push({ id: track.id, points, bounds: L.bounds(points) });
  }
  return paths;
}

function pathAt(route, level) {
  if (route.level === level) return route.shape;
  const points = level >= referenceZoom ? route.points :
    L.LineUtil.simplify(route.points, .4 * 2 ** (referenceZoom - level));
  const shape = new Path2D();
  shape.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) shape.lineTo(points[i].x, points[i].y);
  if (points.length === 1) shape.lineTo(points[0].x, points[0].y);
  route.level = level;
  return route.shape = shape;
}

export function createRouteLayer(map) {
  const Layer = L.Layer.extend({
    onAdd() {
      this.canvas = L.DomUtil.create('canvas', 'route-canvas', map.getPanes().overlayPane);
      this.canvas.setAttribute('aria-hidden', 'true');
      this.canvas.style.transformOrigin = '0 0';
      this.schedule = () => {
        if (!this.frame) this.frame = requestAnimationFrame(() => {
          this.frame = null;
          this.draw();
        });
      };
      this.zoom = () => {
        cancelAnimationFrame(this.frame);
        this.frame = null;
        this.draw();
      };
      map.on('move resize', this.schedule);
      map.on('zoom', this.zoom);
    },
    onRemove() {
      map.off('move resize', this.schedule);
      map.off('zoom', this.zoom);
      cancelAnimationFrame(this.frame);
      clearTimeout(this.settle);
      this.canvas.remove();
    },
    heatLegend(min, peak) {
      const colors = heatColors.slice(heatBand(min, peak), heatBand(peak, peak) + 1);
      return colors.length === 1 ? colors[0] : 'linear-gradient(to right,' + colors.join(',') + ')';
    },
    setView(model, view, grid, selectedIds, lightSurface = false, minimum = 1, mode = 'routes') {
      if (this.view?.tracks !== view.tracks) {
        this.routes = projectRoutes(map, view.tracks);
        this.cells = null;
      }
      if (grid && !this.cells) {
        this.cells = [];
        let peak = 1;
        for (const count of view.passages.values()) peak = Math.max(peak, count);
        for (const [key, count] of view.passages) {
          const bounds = L.bounds(model.cellBounds(key).map(p => map.project(p, referenceZoom)));
          const band = heatBand(count, peak);
          this.cells.push({ bounds, count, band });
        }
      }
      Object.assign(this, { view, grid, selectedIds, lightSurface, minimum, mode, last: null, snapshot: null });
      this.schedule();
    },
    draw(force = false) {
      if (!this.view) return;
      const size = map.getSize(), ratio = Math.min(devicePixelRatio || 1, 2);
      const zoom = map.getZoom(), scale = map.getZoomScale(zoom, referenceZoom);
      const offset = map.containerPointToLayerPoint([0, 0]);
      const origin = map.getPixelOrigin().add(offset);
      const key = [zoom, origin.x, origin.y, size.x, size.y, ratio].join('/');
      if (!force && key === this.last) return;
      this.last = key;
      clearTimeout(this.settle);
      const prev = this.snapshot;
      // Reuse the last raster during small zoom steps. Repaint before it gets blurry.
      if (!force && prev && this.routes.length > 80 && zoom !== prev.zoom &&
          Math.abs(zoom - prev.zoom) < .45 && size.equals(prev.size)) {
        const factor = scale / prev.scale;
        const delta = prev.origin.multiplyBy(factor).subtract(origin);
        if (Math.abs(delta.x) < size.x * .35 && Math.abs(delta.y) < size.y * .35) {
          L.DomUtil.setTransform(this.canvas, offset.add(delta), factor);
          this.settle = setTimeout(() => this.draw(true), 70);
          return;
        }
      }
      this.snapshot = { zoom, scale, origin, size };
      const canvas = this.canvas;
      if (canvas.width !== Math.floor(size.x * ratio) || canvas.height !== Math.floor(size.y * ratio)) {
        canvas.width = size.x * ratio;
        canvas.height = size.y * ratio;
        canvas.style.width = size.x + 'px';
        canvas.style.height = size.y + 'px';
      }
      L.DomUtil.setPosition(canvas, offset);
      const ctx = canvas.getContext('2d');
      ctx.resetTransform();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const viewport = L.bounds(origin.subtract([5, 5]).divideBy(scale), origin.add(size).add([5, 5]).divideBy(scale));
      ctx.save();
      ctx.setTransform(ratio * scale, 0, 0, ratio * scale, -origin.x * ratio, -origin.y * ratio);
      const visible = [];
      for (const route of this.routes) {
        if (!viewport.intersects(route.bounds)) continue;
        visible.push({ shape: pathAt(route, Math.ceil(zoom)), selected: !this.selectedIds || this.selectedIds.has(route.id) });
      }
      const width = Math.max(1.8, Math.min(2.8, 2.2 + (zoom - 13) * .12));
      ctx.lineCap = ctx.lineJoin = 'round';
      const stroke = (color, lineWidth, alpha, muted) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = lineWidth / scale;
        for (const path of visible) {
          ctx.globalAlpha = path.selected ? alpha : muted;
          ctx.stroke(path.shape);
        }
      };
      const light = this.lightSurface;
      if (this.grid) {
        for (const { bounds, count, band } of this.cells) {
          if (count < this.minimum || !viewport.intersects(bounds)) continue;
          ctx.globalAlpha = this.mode === 'routes' ? 1 : .32 + band * .135;
          ctx.fillStyle = heatColors[band];
          const { x, y } = bounds.getSize();
          ctx.fillRect(bounds.min.x, bounds.min.y, x, y);
        }
        // A single mask avoids making overlapping trips look hotter than their cell count.
        const network = new Path2D(), selected = new Path2D();
        for (const path of visible) {
          network.addPath(path.shape);
          if (this.selectedIds && path.selected) selected.addPath(path.shape);
        }
        if (this.mode === 'routes') {
          ctx.globalCompositeOperation = 'destination-in';
          ctx.globalAlpha = this.selectedIds ? .5 : 1;
          ctx.lineWidth = (width + 2.5) / scale;
          ctx.stroke(network);
          ctx.globalCompositeOperation = 'source-over';
        }
        ctx.strokeStyle = light ? '#0c343a' : '#fff';
        ctx.globalAlpha = this.mode === 'routes' ? .09 : .42;
        ctx.lineWidth = 1.1 / scale;
        ctx.stroke(network);
        if (this.selectedIds) {
          ctx.globalAlpha = .95;
          ctx.lineWidth = 2 / scale;
          ctx.stroke(selected);
        }
      } else {
        stroke(light ? '#fff' : '#0e2429', width + 1.8, .9, .25);
        stroke(light ? '#167e87' : '#36b9bf', width, 1, .3);
        ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
        stroke(light ? '#053d48' : '#53b9bb', width, .16, .025);
      }
      ctx.restore();
    }
  });
  return new Layer().addTo(map);
}
