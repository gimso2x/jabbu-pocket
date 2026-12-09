/** The mailbox of a lane's origin, seen by the terminal hand-over. */
export interface LaneSessionOps {
	/** The file the running child has open; undefined without a child (never starts one). */
	openFile(originKey: string): Promise<string | undefined>;
	/** Resolves once no turn runs. */
	whenTurnEnds(originKey: string): Promise<void>;
	/** Stops the child (the lane is held and its turn is over). */
	release(originKey: string): Promise<void>;
	/** Whether a child runs now. */
	childRunning(originKey: string): boolean;
}
