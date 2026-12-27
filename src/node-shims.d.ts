interface NodeRequire {
  (name: string): any;
  main: any;
}
declare const require: NodeRequire;
declare const module: any;
declare const __dirname: string;
declare const __filename: string;
declare const process: any;
declare const Buffer: any;
declare namespace NodeJS {
  type Timeout = any;
}
