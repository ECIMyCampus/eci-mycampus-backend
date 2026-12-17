export interface AcademicProgramProps {
  id?: string;
  name: string;
  code: string;
  degreeLevel: 'PREGRADO' | 'POSGRADO';
  facultyId: string;
  facultyName?: string | null;
  accentColor?: string | null;
  officialUrl?: string | null;
  isActive: boolean;
}

export class AcademicProgram {
  readonly id?: string;
  readonly name: string;
  readonly code: string;
  readonly degreeLevel: 'PREGRADO' | 'POSGRADO';
  readonly facultyId: string;
  readonly facultyName: string | null;
  readonly accentColor: string | null;
  readonly officialUrl: string | null;
  readonly isActive: boolean;

  constructor(props: AcademicProgramProps) {
    this.id = props.id;
    this.name = props.name;
    this.code = props.code;
    this.degreeLevel = props.degreeLevel;
    this.facultyId = props.facultyId;
    this.facultyName = props.facultyName ?? null;
    this.accentColor = props.accentColor ?? null;
    this.officialUrl = props.officialUrl ?? null;
    this.isActive = props.isActive;
  }
}
