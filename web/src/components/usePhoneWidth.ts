import { useEffect, useState } from "react";
const QUERY = "(max-width: 650px)";
export default function usePhoneWidth(): boolean {
    const [phone, setPhone] = useState(() => typeof matchMedia === "function" && matchMedia(QUERY).matches);
    useEffect(() => {
        if (typeof matchMedia !== "function")
            return;
        const query = matchMedia(QUERY), changed = () => setPhone(query.matches);
        changed();
        query.addEventListener("change", changed);
        return () => query.removeEventListener("change", changed);
    }, []);
    return phone;
}
