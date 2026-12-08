"use client";

// The field form's pin preview: one pin at the Latitude/Longitude in the form, so staff can check
// it lands on the field. Leaflet, so imported ONLY through next/dynamic with ssr:false. The pin is
// DRAGGABLE: dropping it hands the new point to onMove, which writes Latitude and Longitude into the
// form draft (6 decimals), exactly as typing them would. Nothing saves from here.

import "leaflet/dist/leaflet.css";
import L from "leaflet";
import { useEffect } from "react";
import { MapContainer, Marker, TileLayer, useMap } from "react-leaflet";
import { MARKS_CSS, pinHtml } from "@/components/locationsMarks";

/* Re-centre only when the point leaves the view (a picked result, a typed number), so a pin that was
 * just dragged inside the map does not yank the map out from under the cursor. */
function Follow({ lat, lng }: { lat: number; lng: number }) {
  const map = useMap();
  useEffect(() => {
    if (!map.getBounds().pad(-0.1).contains([lat, lng])) map.setView([lat, lng], map.getZoom());
  }, [map, lat, lng]);
  return null;
}

export default function FieldPinMap({ lat, lng, onMove }: {
  lat: number; lng: number;
  /** Called once when a drag ends, with the pin's new point. */
  onMove: (lat: number, lng: number) => void;
}) {
  return (
    <>
    <style>{MARKS_CSS}</style>
    <MapContainer center={[lat, lng]} zoom={16} scrollWheelZoom={false} attributionControl
      style={{ height: 200, width: "100%", borderRadius: 8 }}>
      <TileLayer url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' maxZoom={19} />
      <Follow lat={lat} lng={lng} />
      <Marker position={[lat, lng]} draggable autoPan
        eventHandlers={{ dragend: (e) => { const p = (e.target as L.Marker).getLatLng(); onMove(p.lat, p.lng); } }}
        icon={L.divIcon({ className: "loc-pin-wrap fv-pin-drag", html: pinHtml(false), iconSize: [26, 34], iconAnchor: [13, 33] })} />
    </MapContainer>
    </>
  );
}
