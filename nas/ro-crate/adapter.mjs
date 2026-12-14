import { createHash } from 'node:crypto';

export const SPEC = 'https://w3id.org/ro/crate/1.3';
export const EXPORTER = '1.0.0';
const DESCRIPTOR = 'ro-crate-metadata.json';
const link = id => ({ '@id': id });
const hash = text => createHash('sha256').update(text).digest('hex');
const recordId = ({ entryId, revision }) => '#entry-' + entryId + '-r' + revision;

export const LICENSES = Object.freeze({
  restricted: 'Rights are retained. This package grants no additional permission to reuse or redistribute the included material.',
  'CC0-1.0': 'https://creativecommons.org/publicdomain/zero/1.0/',
  'CC-BY-4.0': 'https://creativecommons.org/licenses/by/4.0/',
});

const README = [
  '# Research crate', '',
  'Open ro-crate-metadata.json with a RO-Crate 1.3 reader.',
  'The root Dataset describes the fixed research version. Its hasPart lists the bundled files.',
  'Verify payload file SHA-256 using the sha256 value in each File entity.',
  'An isBasedOn relation identifies a recorded source or sealed input.',
  'For an explicitly recorded CreateAction, object identifies inputs, instrument the tool and result the outputs.',
  'Review the root license before reuse.', '',
].join('\n');

function textFile(path, text, encodingFormat, description) {
  return { path, name: path, text, size: Buffer.byteLength(text), sha256: hash(text), encodingFormat, description };
}

function fileEntity(file) {
  return {
    '@id': file.path,
    '@type': file.script ? ['File', 'SoftwareSourceCode'] : 'File',
    name: file.name,
    description: file.description,
    encodingFormat: file.encodingFormat,
    contentSize: String(file.size),
    sha256: file.sha256,
  };
}

function fact(id, name, value) {
  return { '@id': id, '@type': 'PropertyValue', name, value };
}

// Input consists solely of publication metadata approved by the WouldBag boundary.
export function buildCrate(version, records, release) {
  const readme = textFile('README.md', README, 'text/markdown', 'Instructions for reading and checking the research crate.');
  const files = [readme, ...records.flatMap(record => record.files)];
  const byId = new Map(records.map(record => [recordId(record), record]));
  const graph = [
    { '@id': DESCRIPTOR, '@type': 'CreativeWork', about: link('./'), conformsTo: link(SPEC) },
    {
      '@id': './',
      '@type': 'Dataset',
      name: version.name,
      description: 'Fixed research contents and inputs from a sealed WouldBag research version.',
      dateCreated: version.sealedAt,
      datePublished: release.datePublished,
      license: release.license === 'restricted' ? LICENSES.restricted : link(LICENSES[release.license]),
      version: String(version.revision),
      identifier: [
        link('#research-version-id'),
        link('#source-project-id'),
        link('#source-stage-id'),
        link('#sealed-manifest'),
      ],
      hasPart: files.map(file => link(file.path)),
      mentions: ['#exporter', ...byId.keys()].map(link),
      isBasedOn: records.filter(record => record.input).map(record => link(recordId(record))),
    },
    fact('#research-version-id', 'WouldBag ResearchVersion ID', version.id),
    fact('#source-project-id', 'WouldBag Project ID', version.projectId),
    fact('#source-stage-id', 'WouldBag Stage ID', version.stageId),
    fact('#sealed-manifest', 'WouldBag sealed manifest SHA-256', version.manifestSha256),
    fact('#exporter', 'WouldBag RO-Crate Adapter version', EXPORTER),
    ...files.map(fileEntity),
  ];
  if (release.license !== 'restricted') {
    graph.push({
      '@id': LICENSES[release.license], '@type': 'CreativeWork', name: release.license,
      description: release.license === 'CC0-1.0' ? 'Creative Commons CC0 1.0 Universal.' : 'Creative Commons Attribution 4.0 International.',
    });
  }
  if (graph[1].isBasedOn.length === 0) delete graph[1].isBasedOn;

  for (const record of records) {
    const id = recordId(record);
    const original = {
      '@id': id,
      '@type': 'CreativeWork',
      name: record.title,
      version: String(record.revision),
      identifier: ['wouldbag:entry:' + record.entryId + ':revision:' + record.revision, link(id + '-record-sha256')],
    };
    graph.push(original, fact(id + '-record-sha256', 'WouldBag entry revision SHA-256', record.recordHash));
    if (record.files.length) original.hasPart = record.files.map(file => link(file.path));
    if (record.credit) original.creditText = record.credit;
    if (record.doi) original.sameAs = link(record.doi);
    if (record.authors.length) {
      original.author = record.authors.map((person, index) => {
        const authorId = id + '-author-' + (index + 1);
        graph.push({ '@id': authorId, '@type': person.type, name: person.name });
        return link(authorId);
      });
    }
    for (const source of record.sources) {
      const targetId = recordId(source);
      const target = byId.get(targetId);
      if (target && target !== record) {
        const property = target.literature ? 'citation' : 'isBasedOn';
        (original[property] ??= []).push(link(targetId));
      }
    }
    if (record.activity) {
      const { name, inputs, instrument, software, agent } = record.activity;
      const actionId = id + '-creation';
      const targets = inputs.map(source => byId.get(recordId(source)));
      const tool = instrument && byId.get(recordId(instrument))?.files.find(file => file.script);
      const softwareId = software && id + '-software';
      const agentId = agent && id + '-agent';
      if (softwareId) graph.push({
        '@id': softwareId, '@type': software.runtime && tool ? ['SoftwareApplication', 'ComputerLanguage'] : 'SoftwareApplication',
        name: software.name, version: software.version, url: software.url,
      });
      if (softwareId && software.runtime && tool) {
        const entity = graph.find(entity => entity['@id'] === tool.path);
        entity.programmingLanguage ??= link(softwareId);
      }
      if (agentId) {
        const { type, ...details } = agent;
        graph.push({ '@id': agentId, '@type': type, ...details });
      }
      const objects = targets.flatMap(target => target.files.length ? target.files.map(file => link(file.path)) : [link(recordId(target))]);
      const action = {
        '@id': actionId, '@type': 'CreateAction', name,
        object: objects, result: record.files.map(file => link(file.path)),
      };
      if (tool || softwareId) action.instrument = [tool?.path, softwareId].filter(Boolean).map(link);
      if (agentId) action.agent = link(agentId);
      graph.push(action);
      graph[1].mentions.push(link(actionId));
    }
  }
  for (const entity of graph) {
    for (const [property, value] of Object.entries(entity)) {
      if (Array.isArray(value) && value.length === 1) entity[property] = value[0];
    }
  }
  const metadata = { '@context': SPEC + '/context', '@graph': graph };
  const descriptor = textFile(DESCRIPTOR, JSON.stringify(metadata, null, 2) + '\n', 'application/ld+json', 'RO-Crate metadata descriptor.');
  return { metadata, files: [descriptor, ...files] };
}
