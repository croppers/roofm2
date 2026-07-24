'use client';
import React, { useEffect, useRef, useCallback } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet-draw';
import 'leaflet-draw/dist/leaflet.draw.css';

interface MapProps {
  center: { lat: number; lng: number };
  showLocationMarker: boolean;
  onPolygonComplete: (coords: { lat: number; lng: number }[]) => void;
  outlineCoords: { lat: number; lng: number }[] | null;
}

export default function Map({
  center,
  showLocationMarker,
  onPolygonComplete,
  outlineCoords,
}: MapProps) {
  const mapRef = useRef<L.Map | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const drawnItemsRef = useRef<L.FeatureGroup | null>(null);
  const locationMarkerRef = useRef<L.CircleMarker | null>(null);
  const onPolygonCompleteRef = useRef(onPolygonComplete);
  onPolygonCompleteRef.current = onPolygonComplete;

  const drawPolygon = useCallback((coords: { lat: number; lng: number }[]) => {
    const drawnItems = drawnItemsRef.current;
    if (!drawnItems || coords.length === 0) return;

    drawnItems.clearLayers();
    const latlngs = coords.map(c => L.latLng(c.lat, c.lng));
    const polygon = L.polygon(latlngs, {
      color: '#3b82f6',
      weight: 2,
      fillOpacity: 0.3,
    });
    drawnItems.addLayer(polygon);
    if (mapRef.current) {
      mapRef.current.fitBounds(polygon.getBounds(), { padding: [40, 40], maxZoom: 20 });
    }
  }, []);

  // Initialize map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [center.lat, center.lng],
      zoom: 18,
      zoomControl: true,
    });

    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Powered by Esri | Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community',
      maxZoom: 21,
      maxNativeZoom: 19,
    }).addTo(map);

    const drawnItems = new L.FeatureGroup();
    map.addLayer(drawnItems);
    drawnItemsRef.current = drawnItems;

    const drawControl = new L.Control.Draw({
      position: 'topright',
      draw: {
        polygon: {
          shapeOptions: {
            color: '#3b82f6',
            weight: 2,
            fillOpacity: 0.3,
          },
        },
        polyline: false,
        rectangle: false,
        circle: false,
        circlemarker: false,
        marker: false,
      },
      edit: {
        featureGroup: drawnItems,
        remove: true,
      },
    });
    map.addControl(drawControl);

    map.on(L.Draw.Event.CREATED, (e: L.LeafletEvent) => {
      const event = e as L.DrawEvents.Created;
      drawnItems.clearLayers();
      drawnItems.addLayer(event.layer);
      const latlngs = (event.layer as L.Polygon).getLatLngs()[0] as L.LatLng[];
      const coords = latlngs.map(ll => ({ lat: ll.lat, lng: ll.lng }));
      onPolygonCompleteRef.current(coords);
    });

    map.on(L.Draw.Event.DELETED, () => {
      onPolygonCompleteRef.current([]);
    });

    // Recalculate area after editing
    map.on(L.Draw.Event.EDITED, () => {
      const layers = drawnItems.getLayers();
      if (layers.length > 0) {
        const latlngs = (layers[0] as L.Polygon).getLatLngs()[0] as L.LatLng[];
        const coords = latlngs.map(ll => ({ lat: ll.lat, lng: ll.lng }));
        onPolygonCompleteRef.current(coords);
      }
    });

    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Update center when it changes
  useEffect(() => {
    if (mapRef.current) {
      mapRef.current.setView([center.lat, center.lng], 18);
    }
  }, [center]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (!showLocationMarker) {
      locationMarkerRef.current?.remove();
      locationMarkerRef.current = null;
      return;
    }

    if (locationMarkerRef.current) {
      locationMarkerRef.current.setLatLng([center.lat, center.lng]);
      return;
    }

    locationMarkerRef.current = L.circleMarker([center.lat, center.lng], {
      radius: 5,
      color: '#ffffff',
      weight: 2,
      fillColor: '#2563eb',
      fillOpacity: 1,
    })
      .bindTooltip('Searched location')
      .addTo(map);
  }, [center, showLocationMarker]);

  // Draw auto-outline when outlineCoords changes
  useEffect(() => {
    if (outlineCoords === null) {
      drawnItemsRef.current?.clearLayers();
      return;
    }
    if (outlineCoords.length >= 3) {
      drawPolygon(outlineCoords);
    }
  }, [outlineCoords, drawPolygon]);

  return (
    <div
      className="h-full overflow-hidden rounded-xl border border-gray-200 shadow-sm dark:border-gray-700"
      role="region"
      aria-label="Satellite map and roof outline editor"
    >
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
    </div>
  );
}
