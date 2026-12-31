export const CALLS_ENABLED = (() => {
    try {
        return localStorage.getItem("earmark.calls") !== "0";
    }
    catch {
        return true;
    }
})();
