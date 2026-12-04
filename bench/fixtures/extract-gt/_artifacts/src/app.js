import "./styles/app.css";
import settings from "../config/settings.json";
import { promises as fs } from "node:fs";

export async function loadTemplate() {
    const raw = await fs.readFile("data/template.txt", "utf8");
    return `${settings.mode}:${raw}`;
}
