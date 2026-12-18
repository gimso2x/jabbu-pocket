export class LaneSpecError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LaneSpecError";
	}
}
