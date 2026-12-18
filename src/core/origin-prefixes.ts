/** Origin keys of lane sessions and of the removed TASK path's worker sessions (`jabbu/task/<agent>`, left in older ledgers); a key is built here, never parsed. */
export const LANE_ORIGIN_PREFIX = "jabbu/work/";

export const laneOriginKey = (name: string): string => `${LANE_ORIGIN_PREFIX}${name}`;
export const isLaneOrigin = (originKey: string): boolean => originKey.startsWith(LANE_ORIGIN_PREFIX);
export const TASK_ORIGIN_PREFIX = "jabbu/task/";
export const taskOriginKey = (agent: string): string => `${TASK_ORIGIN_PREFIX}${agent}`;
export const isTaskOrigin = (originKey: string): boolean => originKey.startsWith(TASK_ORIGIN_PREFIX);
export const MONITOR_ORIGIN_PREFIX = "monitor/";
export const monitorOrigin = (monitorId: string): string => `${MONITOR_ORIGIN_PREFIX}${monitorId}`;
