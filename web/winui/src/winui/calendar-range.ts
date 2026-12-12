// Syncfusion.Calendar.WinUI 35.1.39: Themes/calendar.xaml, calendaritem.xaml,
// themeresources.xaml and Core/Themes/DensityStyles/Standard.xaml.
// https://www.nuget.org/packages/Syncfusion.Calendar.WinUI/35.1.39
export const RANGE_CELL_SIZE = 40;
export const RANGE_CELL_BORDER = 2;
export const RANGE_CELL_STROKE = 1.5;
export const RANGE_COLUMNS = 7;
export const RANGE_ROWS = 6;
export const RANGE_LARGE_COLUMNS = 4;
export const RANGE_CONTENT_SIZE = RANGE_COLUMNS * RANGE_CELL_SIZE;
// WinUI 3 CalendarView display-mode transitions (DisplayModeStates) cross-zoom
// around the view center: the outgoing view fades to 0 and scales to 0.84
// (drilling up) or 1.29 (drilling down) over 150ms on
// ControlFastOutSlowInKeySpline, while the incoming view stays hidden for 150ms
// and then fades in and scales from 1.29 (up) or 0.84 (down) to 1 over 350ms
// (keyframe at 500ms) on the same spline. HeaderButtonStates fades HeaderButton
// opacity from 0 to 1 over 167ms (CONTROL_FAST_ANIMATION_MS, linear) on
// display-mode changes only, not on pagination.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/CalendarView_themeresources.xaml#L459-L466
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/CalendarView_themeresources.xaml#L495-L666
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/dxaml/lib/CalendarView_Partial.cpp#L886-L892
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/dxaml/lib/CalendarView_Partial.cpp#L1253-L1268
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/dxaml/lib/CalendarView_Partial.cpp#L2041
export const CALENDAR_DRILL_OUT_MS = 150;
export const CALENDAR_DRILL_IN_MS = 350;
export const CALENDAR_DRILL_SCALE_DOWN = 0.84;
export const CALENDAR_DRILL_SCALE_UP = 1.29;
