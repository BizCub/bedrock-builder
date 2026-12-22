import { resolve } from "node:path";
import { configure } from "./dependencies.ts";

configure(resolve(process.argv[2]));
