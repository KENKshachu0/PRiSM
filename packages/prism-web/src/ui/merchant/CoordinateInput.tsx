import { useEffect, useState, type InputHTMLAttributes } from "react";

export function parseCoordinate(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * A latitude or longitude typed by hand. What is being typed stays as written, since `-` and `31.` are not numbers yet;
 * the field follows the value only when something else changes it, such as the map.
 */
export function CoordinateInput({ value, onValue, ...input }: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> & {
  value: number | null;
  onValue: (value: number | null) => void;
}) {
  const written = (each: number | null) => (each === null ? "" : String(each));
  const [text, setText] = useState(() => written(value));
  useEffect(() => {
    setText((current) => (parseCoordinate(current) === value ? current : written(value)));
  }, [value]);
  return <input {...input} value={text} onChange={(event) => {
    setText(event.target.value);
    onValue(parseCoordinate(event.target.value));
  }} />;
}
