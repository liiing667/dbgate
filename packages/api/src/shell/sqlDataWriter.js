const fs = require('fs');
const stream = require('stream');
const path = require('path');
const { driverBase, getLogger } = require('dbgate-tools');
const requireEngineDriver = require('../utility/requireEngineDriver');
const logger = getLogger('sqlDataWriter');

class SqlizeStream extends stream.Transform {
  constructor({ fileName, dataName, driver }) {
    super({ objectMode: true });
    this.wasHeader = false;
    this.tableName = path.parse(fileName).name;
    this.dataName = dataName;
    // an explicitly passed driver wins over the engine announced by the stream header
    this.driver = driver || driverBase;
    this.hasExplicitDriver = !!driver;
  }
  _transform(chunk, encoding, done) {
    let skip = false;
    if (!this.wasHeader) {
      if (chunk.__isStreamHeader) {
        skip = true;
        this.tableName = chunk.pureName;
        if (chunk.engine && !this.hasExplicitDriver) {
          // @ts-ignore
          this.driver = requireEngineDriver(chunk.engine) || driverBase;
        }
      }
      this.wasHeader = true;
    }
    if (!skip) {
      const dmp = this.driver.createDumper();
      dmp.put(
        '^insert ^into %f (%,i) ^values (%,v);\n',
        { pureName: this.dataName || this.tableName },
        Object.keys(chunk),
        Object.values(chunk)
      );
      this.push(dmp.s);
    }
    done();
  }
}

function resolveSqlDriver(driver) {
  if (!driver) return null;
  if (typeof driver === 'string') {
    // engine string, e.g. mysql@dbgate-plugin-mysql
    return requireEngineDriver(driver);
  }
  return driver;
}

/**
 * Creates writer object for SQL file for {@link copyStream} function.
 * @param {object} options
 * @param {string} options.fileName - file name
 * @param {string} [options.dataName] - table name used in INSERT statements
 * @param {object|string} [options.driver] - explicit SQL export driver (driver object or engine
 *   string); when set, it is used for the generated SQL even if the stream header announces
 *   a different engine
 * @param {string} [options.encoding] - encoding of the file
 * @returns {Promise<writerType>} - writer object
 */
async function sqlDataWriter({ fileName, dataName, driver, encoding = 'utf-8' }) {
  logger.info(`DBGM-00063 Writing file ${fileName}`);
  const stringify = new SqlizeStream({ fileName, dataName, driver: resolveSqlDriver(driver) });
  const fileStream = fs.createWriteStream(fileName, encoding);
  return [stringify, fileStream];
  // stringify.pipe(fileStream);
  // stringify['finisher'] = fileStream;
  // return stringify;
}

module.exports = sqlDataWriter;
