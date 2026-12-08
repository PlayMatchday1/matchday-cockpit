"use client";

// The field form's pin preview: one pin at the Latitude/Longitude in the form, so staff can check
// it lands on the field. Leaflet, so imported ONLY through next/dynamic with ssr:false. Read-only:
// it shows what is typed or picked and moves nothing.

import "leaflet/dist/leaflet.css";
import L from "leaflet";
import { useEffect } from "react";
import { MapContainer, Marker, TileLayer, useMap } from "react-leaflet";
import { MARKS_CSS, pinHtml } from "@/components/locationsMarks";

function Follow({ lat, lng }: { lat: number; lng: number }) {
  const map = useMap();
  useEffect(() => { map.setView([lat, lng], map.getZoom()); }, [map, lat, lng]);
  return null;
}

export default function FieldPinMap({ lat, lng }: { lat: number; lng: number }) {
  return (
    <>
    <style>{MARKS_CSS}</style>
    <MapContainer center={[lat, lng]} zoom={16} scrollWheelZoom={false} attributionControl
      style={{ height: 200, width: "100%", borderRadius: 8 }}>
      <TileLayer url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' maxZoom={19} />
      <Follow lat={lat} lng={lng} />
      <Marker position={[lat, lng]} interactive={false}
        icon={L.divIcon({ className: "loc-pin-wrap", html: pinHtml(false), iconSize: [26, 34], iconAnchor: [13, 33] })} />
    </MapContainer>
    </>
  );
}
