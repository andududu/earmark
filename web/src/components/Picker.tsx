import Dropdown, { type DropdownOption } from "./Dropdown";
export interface PickerOption {
    value: string;
    label: string;
    dot?: string;
    sub?: string;
}
export interface PickerGroup {
    label?: string;
    options: PickerOption[];
}
export default function Picker({ value, onChange, groups, placeholder = "Choose…", variant = "input", ariaLabel }: {
    value: string;
    onChange: (v: string) => void;
    groups: PickerGroup[];
    placeholder?: string;
    variant?: "input" | "pill";
    ariaLabel?: string;
}) {
    const options: DropdownOption[] = groups.flatMap(group => group.options.map(o => ({ value: o.value, label: o.label, dot: o.dot, hint: o.sub, group: group.label })));
    return <Dropdown value={value} onChange={onChange} options={options} groupOrder={groups.map(g => g.label ?? "")} placeholder={placeholder} ariaLabel={ariaLabel ?? placeholder} triggerClassName={`dropdown-${variant}`}/>;
}
